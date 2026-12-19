/** Baileys AuthenticationState over an `AuthKV` (encrypted Postgres in the gateway). Never a local folder (3.4). */
import { BufferJSON, initAuthCreds, proto, type AuthenticationState, type SignalDataTypeMap } from 'baileys';
import type { AuthKV } from './types.js';

export async function createAuthState(kv: AuthKV): Promise<{ state: AuthenticationState; saveCreds: () => Promise<void> }> {
  const stored = await kv.readCreds();
  const creds = stored ? JSON.parse(stored, BufferJSON.reviver) : initAuthCreds();
  const state: AuthenticationState = {
    creds,
    keys: {
      get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
        const raw = await kv.readKeys(ids.map((id) => `${type}:${id}`));
        const out: { [id: string]: SignalDataTypeMap[T] } = {};
        for (const id of ids) {
          const json = raw[`${type}:${id}`];
          if (json === undefined) continue;
          let value = JSON.parse(json, BufferJSON.reviver);
          if (type === 'app-state-sync-key' && value) value = proto.Message.AppStateSyncKeyData.fromObject(value);
          out[id] = value;
        }
        return out;
      },
      set: async (data) => {
        const entries: Record<string, string | null> = {};
        for (const [type, byId] of Object.entries(data)) {
          for (const [id, value] of Object.entries(byId ?? {})) {
            entries[`${type}:${id}`] = value == null ? null : JSON.stringify(value, BufferJSON.replacer);
          }
        }
        await kv.writeKeys(entries);
      },
    },
  };
  const saveCreds = () => kv.writeCreds(JSON.stringify(state.creds, BufferJSON.replacer));
  // Persist fresh creds first: the session row must exist before any key is written.
  if (!stored) await saveCreds();
  return { state, saveCreds };
}
