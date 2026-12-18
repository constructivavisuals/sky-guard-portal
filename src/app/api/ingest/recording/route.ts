import { after, type NextRequest } from "next/server";

import { hetznerStorageConfig, relaySecrets } from "@/lib/env.ts";
import { clientIp, takeIngestToken } from "@/lib/ingest/rate-limit.ts";
import {
  mayIssueUploadUrl,
  parseRecordingAnnounce,
} from "@/lib/ingest/recording-payload.ts";
import { publicFailureReason } from "@/lib/ingest/signature.ts";
import { verifyRelay } from "@/lib/ingest/verify-relay.ts";
import { quotaMessage, quotaState } from "@/lib/recordings/quota.ts";
import {
  DEFAULT_RECORDING_BACKEND,
  UPLOAD_URL_TTL_SECONDS,
  recordingPath,
  recordingPlayback,
} from "@/lib/recordings/storage.ts";
import { presignUrl } from "@/lib/storage/s3.ts";
import { supabaseAdmin } from "@/lib/supabase-admin.ts";

// POST /api/ingest/recording
//
// Relay ohlásí, že má hotový záznam ze stavební kamery. Portál ho
// zapíše a vrátí JEDNORÁZOVOU nahrávací adresu; soubor jde pak přímo
// do úložiště, mimo tuhle funkci.
//
// ═══ Proč to nejde jedním požadavkem se souborem ═══════════════════
// Serverless funkce má strop na velikost těla v jednotkách MB a minutový
// úsek z kamery jich má desítky. Ale i kdyby prošel, byl by to zbytečný
// průtok dat přes Vercel — soubor si úložiště umí převzít samo.
//
// ═══ Proč relay nemá klíč k úložišti ═══════════════════════════════
// Ani u Hetzneru: S3 klíč platí na CELÝ bucket a žádnou RLS nezná,
// takže by kompromitace VPS znamenala přístup k záznamům ze všech
// lokalit. Relay proto drží jediné tajemství, RELAY_SECRET, kterým se
// podepisuje tady, a nahrávací adresu dostane hotovou. Video jde do
// Hetzneru přímo, mimo portál — relay i bucket stojí ve Falkensteinu,
// takže je ten přenos zadarmo a nikam se neobjíždí.
//
// ═══ Strop na objem ════════════════════════════════════════════════
// Hetzner tvrdý limit nenabízí. Když se strop lokality vyčerpá, příjem
// se ZASTAVÍ (507) — jinak by zaseknutá retence tiše vyjela přes
// rozpočet. Je to 5xx schválně: relay to nesmí brát jako vadu souboru
// a soubor zahodit, má ho nechat ležet a zkusit to znovu.
//
// ═══ Relay není kamera ═════════════════════════════════════════════
// Podepisuje se vlastním tajemstvím, ne klíčem kamery — mluví za víc
// kamer naráz a kameru pojmenuje sériovým číslem v těle. Kamera musí
// být v portálu vedená jako obsluhovaná relayem — s vyplněnou
// `lan_ip`, stejně jako u podpisu detekce ve verify-camera.ts. Za
// kameru bez ní relay mluvit nesmí.

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Tělo je jen metadata; soubor jde jinudy. */
const MAX_BODY_BYTES = 8 * 1024;

function jsonError(status: number, error: string, detail?: unknown) {
  return Response.json(
    detail === undefined ? { error } : { error, detail },
    { status },
  );
}

interface CameraRow {
  id: string;
  site_id: string;
  /** Vyplněná = kameru obsluhuje relay a smí za ni ohlásit záznam. */
  lan_ip: string | null;
}

interface ExistingRow {
  id: string;
  storage_path: string | null;
  uploaded_at: string | null;
  video_expired_at: string | null;
}

export async function POST(request: NextRequest): Promise<Response> {
  const receivedAt = new Date();
  const ip = clientIp(request.headers);

  const rawBody = await request.text();
  if (rawBody.length > MAX_BODY_BYTES) {
    console.warn("Ohlášení záznamu odmítnuto: tělo je moc velké", { ip });
    return jsonError(413, "payload_too_large");
  }

  let secrets: string[];
  try {
    secrets = relaySecrets();
  } catch {
    console.error("RELAY_SECRET není nastavený");
    return jsonError(500, "server_misconfigured");
  }

  // Podpis se ověřuje PŘED čtením těla jako JSON: nepodepsanému
  // volajícímu se nemá co odpovídat o tvaru našeho API.
  const signature = request.headers.get("x-signature");
  const timestamp = request.headers.get("x-timestamp");

  const check = verifyRelay({
    rawBody,
    signature,
    timestamp,
    now: receivedAt,
    secrets,
  });
  const usedPrevious = check.valid && check.usedPrevious;

  if (!check.valid) {
    console.warn("Ohlášení záznamu odmítnuto: podpis neprošel", {
      ip,
      duvod: check.reason,
    });
    return jsonError(401, "unauthorized", publicFailureReason(check.reason) ?? undefined);
  }

  if (usedPrevious) {
    // Rotace RELAY_SECRET ještě neskončila. Bez tohohle hlášení by se
    // nedalo poznat, kdy se dá stará hodnota smazat.
    console.warn("Relay jede na PŘEDCHOZÍM tajemství — čeká na přepnutí", { ip });
  }

  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return jsonError(400, "invalid_json");
  }

  const parsed = parseRecordingAnnounce(body, receivedAt);
  if (!parsed.ok) {
    console.warn("Ohlášení záznamu odmítnuto: vadný obsah", {
      ip,
      duvody: parsed.errors,
    });
    return jsonError(400, "invalid_payload", parsed.errors);
  }

  const { payload } = parsed;
  const db = supabaseAdmin();

  const limit = await takeIngestToken(db, {
    cameraSerial: payload.cameraSerial,
    ip,
  });
  if (!limit.allowed) {
    return jsonError(429, "rate_limited");
  }

  // ── Kamera ─────────────────────────────────────────────────────
  const { data: camera, error: cameraError } = await db
    .from("cameras")
    .select("id, site_id, lan_ip")
    .eq("serial_number", payload.cameraSerial)
    .maybeSingle<CameraRow>();

  if (cameraError) {
    console.error("Dohledání kamery selhalo", { message: cameraError.message });
    return jsonError(500, "lookup_failed");
  }

  if (!camera) {
    console.warn("Ohlášení záznamu: neznámá kamera", {
      ip,
      serial: payload.cameraSerial,
    });
    return jsonError(404, "unknown_camera");
  }

  if (!camera.lan_ip) {
    // Kameru, kterou relay neobsluhuje, nemá za co ohlašovat. Kdyby to
    // prošlo, dal by se relayovým tajemstvím podvrhnout záznam
    // libovolné kamery v portálu.
    //
    // Kód chyby zůstává `camera_not_ftp`: relay se řídí jen stavem 409
    // a změna názvu by rozbila kontrakt bez užitku.
    console.warn("Ohlášení záznamu: kamera nemá lan_ip, relay ji neobsluhuje", {
      camera_id: camera.id,
    });
    return jsonError(409, "camera_not_ftp");
  }

  // ── Strop na objem ─────────────────────────────────────────────
  // Před vystavením adresy, ne po něm: adresa vystavená přes strop by
  // se dala použít i potom, co se příjem „zastavil“.
  const strop = await zkontrolovatStrop(db, camera.site_id);
  if (strop?.exceeded) {
    console.error("Příjem záznamů zastaven: vyčerpaný strop", {
      site_id: camera.site_id,
      pouzito: strop.usedBytes,
      strop: strop.quotaBytes,
    });
    return jsonError(507, "storage_quota_exceeded");
  }

  // ── Idempotence ────────────────────────────────────────────────
  const { data: existing } = await db
    .from("camera_recordings")
    .select("id, storage_path, uploaded_at, video_expired_at")
    .eq("sd_file_path", payload.sdFilePath)
    .maybeSingle<ExistingRow>();

  if (existing) {
    const stav = recordingPlayback(existing);

    if (!mayIssueUploadUrl(stav)) {
      // Soubor už dorazil. Vystavit adresu znovu by znamenalo dát
      // možnost přepsat hotový záznam.
      return Response.json(
        { recording_id: existing.id, status: stav, upload_url: null },
        { status: 200 },
      );
    }

    // Nedokončený pokus: relay to zkouší znovu, dostane novou adresu
    // na tutéž cestu.
    if (existing.storage_path) {
      const url = podepsatNahrani(existing.storage_path);
      if (!url) return jsonError(500, "upload_url_failed");
      return Response.json(
        { recording_id: existing.id, storage_path: existing.storage_path, ...url },
        { status: 200 },
      );
    }
  }

  // ── Nový záznam ────────────────────────────────────────────────
  const storagePath = recordingPath({
    siteId: camera.site_id,
    cameraId: camera.id,
    startedAt: payload.startedAt,
    eventType: payload.eventType,
    mediaType: payload.mediaType,
  });

  if (!storagePath) {
    return jsonError(400, "invalid_payload", ["z těchhle údajů nejde složit cesta"]);
  }

  const { data: created, error: insertError } = await db
    .from("camera_recordings")
    .insert({
      camera_id: camera.id,
      started_at: payload.startedAt.toISOString(),
      ended_at: payload.endedAt?.toISOString() ?? null,
      event_type: payload.eventType,
      sd_file_path: payload.sdFilePath,
      storage_path: storagePath,
      storage_backend: DEFAULT_RECORDING_BACKEND,
      // uploaded_at se vyplní až potvrzením. Do té doby je to záznam,
      // ke kterému soubor teprve poletí.
    })
    .select("id")
    .single();

  if (insertError || !created) {
    // 23505 = jiný běh relaye stihl týž soubor mezitím. Není to chyba,
    // ale závod — a vyhrál ten druhý.
    if (insertError?.code === "23505") {
      return jsonError(409, "duplicate_recording");
    }
    console.error("Zápis záznamu selhal", {
      camera_id: camera.id,
      message: insertError?.message,
    });
    return jsonError(500, "insert_failed");
  }

  const url = podepsatNahrani(storagePath);
  if (!url) return jsonError(500, "upload_url_failed");

  // Kamera se ozvala. Tohle razítko nahrazuje celý hlídač výpadků
  // z constructiva-portal — Sky Guard z něj umí varovat sám.
  after(async () => {
    const { error } = await db
      .from("cameras")
      .update({ last_seen_at: receivedAt.toISOString() })
      .eq("id", camera.id);
    if (error) {
      console.error("Zápis last_seen_at selhal", {
        camera_id: camera.id,
        message: error.message,
      });
    }
  });

  console.info("Záznam ohlášen", {
    recording_id: created.id,
    camera_id: camera.id,
    sd_file_path: payload.sdFilePath,
  });

  return Response.json(
    { recording_id: created.id, storage_path: storagePath, ...url },
    { status: 201 },
  );
}

/**
 * Jednorázová adresa pro nahrání do Hetzneru.
 *
 * Podepisuje se JEN host (viz s3.ts) — relay posílá vlastní
 * Content-Type a Content-Length a ty do podpisu nesmí, jinak by stačil
 * rozdíl v hlavičce a úložiště by vrátilo 403 bez vysvětlení.
 *
 * Není async: podpis je čistý výpočet, nikam se nevolá. To je proti
 * Supabase, kde se o adresu muselo požádat.
 */
function podepsatNahrani(
  storagePath: string,
): { upload_url: string; expires_in: number } | null {
  try {
    return {
      upload_url: presignUrl(hetznerStorageConfig(), {
        method: "PUT",
        key: storagePath,
        expiresIn: UPLOAD_URL_TTL_SECONDS,
      }),
      expires_in: UPLOAD_URL_TTL_SECONDS,
    };
  } catch (caught) {
    console.error("Podepsání nahrávací adresy selhalo", {
      storage_path: storagePath,
      message: caught instanceof Error ? caught.message : String(caught),
    });
    return null;
  }
}

/**
 * Kolik lokalita zabírá a jestli je ještě pod stropem.
 *
 * Vrací null, když se to nedá zjistit — a to se bere jako „přijímej“.
 * Fail-open je tu úmysl: strop je ochrana rozpočtu, kdežto zastavený
 * příjem je díra v ostraze stavby. Chybějící sloupec nebo funkce
 * (migrace 20260918120000 ještě neběžela) proto nesmí odstavit kamery;
 * hlásí se to ale jako chyba, ne šeptem.
 */
async function zkontrolovatStrop(
  db: ReturnType<typeof supabaseAdmin>,
  siteId: string,
): Promise<ReturnType<typeof quotaState> | null> {
  const [{ data: site, error: siteError }, { data: pouzito, error: rpcError }] =
    await Promise.all([
      db
        .from("sites")
        .select("name, recording_quota_bytes")
        .eq("id", siteId)
        .maybeSingle<{ name: string; recording_quota_bytes: number | null }>(),
      db.rpc("site_recording_bytes", { p_site_id: siteId }),
    ]);

  if (siteError || rpcError) {
    console.error("Strop na záznamy se nepodařilo ověřit — přijímám dál", {
      site_id: siteId,
      message: siteError?.message ?? rpcError?.message,
    });
    return null;
  }

  const stav = quotaState(Number(pouzito ?? 0), site?.recording_quota_bytes);

  if (stav.warning) {
    console.warn(quotaMessage(site?.name ?? siteId, stav));
  }

  return stav;
}
