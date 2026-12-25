import type { DeviceLink } from "../transport/device-link.js";
import { type CompanionState, SKILLS_SYNC_MAX_BYTES, buildSyncPayload } from "./store.js";

const CHUNK_RAW_BYTES = 2048; // Encodes to <= 2732 B base64, well below 4096 B CTRL_JSON limit

export interface SyncResult {
  ok: boolean;
  alreadyUpToDate: boolean;
  version: number;
  crc32: number;
  totalBytes: number;
  chunksSent: number;
  error?: string;
}

/**
 * Executes Section 4.4 atomic sync protocol:
 *   1. skills_sync.begin (schema, version, total_bytes, crc32)
 *   2. skills_sync.chunk (version, offset, data_b64) with per-offset ACK (idempotent on retry)
 *   3. skills_sync.commit (version, total_bytes, crc32) -> board verifies, writes inactive slot,
 *      re-reads & verifies, then atomically switches skills.meta before sending ACK.
 */
export async function syncSkillsToBoard(
  link: DeviceLink,
  state: CompanionState,
): Promise<SyncResult> {
  const built = buildSyncPayload(state);
  const { jsonBytes, crc32, exceedsLimit } = built;

  if (exceedsLimit) {
    return {
      ok: false,
      alreadyUpToDate: false,
      version: state.skillsVersion,
      crc32,
      totalBytes: jsonBytes.length,
      chunksSent: 0,
      error: `清单超过上限 (${jsonBytes.length} B > ${SKILLS_SYNC_MAX_BYTES} B)，请精简后重试`,
    };
  }

  const beginAck = await link.sendCtrlRequest(
    {
      type: "skills_sync.begin",
      link_id: link.linkId,
      schema: state.schema,
      version: state.skillsVersion,
      total_bytes: jsonBytes.length,
      crc32,
    },
    5000,
    1,
  );

  if (beginAck["ok"] === false) {
    return {
      ok: false,
      alreadyUpToDate: false,
      version: state.skillsVersion,
      crc32,
      totalBytes: jsonBytes.length,
      chunksSent: 0,
      error: String(beginAck["error"] ?? "skills_sync.begin rejected"),
    };
  }

  if (beginAck["already_committed"] === true) {
    return {
      ok: true,
      alreadyUpToDate: true,
      version: state.skillsVersion,
      crc32,
      totalBytes: jsonBytes.length,
      chunksSent: 0,
    };
  }

  const boardMaxChunk =
    typeof beginAck["max_chunk_bytes"] === "number" && beginAck["max_chunk_bytes"] >= 256
      ? Math.min(CHUNK_RAW_BYTES, beginAck["max_chunk_bytes"])
      : CHUNK_RAW_BYTES;

  let chunksSent = 0;
  for (let offset = 0; offset < jsonBytes.length; offset += boardMaxChunk) {
    const slice = jsonBytes.subarray(offset, Math.min(offset + boardMaxChunk, jsonBytes.length));
    const b64 = Buffer.from(slice).toString("base64");

    let chunkAck: Record<string, unknown> | null = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        chunkAck = await link.sendCtrlRequest(
          {
            type: "skills_sync.chunk",
            link_id: link.linkId,
            version: state.skillsVersion,
            offset,
            data_b64: b64,
          },
          5000,
          1,
        );
        break;
      } catch (err) {
        if (attempt === 1) {
          return {
            ok: false,
            alreadyUpToDate: false,
            version: state.skillsVersion,
            crc32,
            totalBytes: jsonBytes.length,
            chunksSent,
            error: `分块 offset=${offset} 发送失败: ${String(err)}`,
          };
        }
      }
    }

    if (!chunkAck || chunkAck["ok"] !== true) {
      return {
        ok: false,
        alreadyUpToDate: false,
        version: state.skillsVersion,
        crc32,
        totalBytes: jsonBytes.length,
        chunksSent,
        error: String(chunkAck?.["error"] ?? `chunk offset=${offset} rejected`),
      };
    }
    chunksSent++;
  }

  const commitAck = await link.sendCtrlRequest(
    {
      type: "skills_sync.commit",
      link_id: link.linkId,
      version: state.skillsVersion,
      total_bytes: jsonBytes.length,
      crc32,
    },
    8000,
    1,
  );

  if (commitAck["ok"] !== true) {
    return {
      ok: false,
      alreadyUpToDate: false,
      version: state.skillsVersion,
      crc32,
      totalBytes: jsonBytes.length,
      chunksSent,
      error: String(commitAck["error"] ?? "skills_sync.commit failed"),
    };
  }

  return {
    ok: true,
    alreadyUpToDate: false,
    version: state.skillsVersion,
    crc32,
    totalBytes: jsonBytes.length,
    chunksSent,
  };
}
