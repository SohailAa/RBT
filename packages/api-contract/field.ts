export type FieldIdentity = { id: number; name: string; role: 'RBT'; clinic_id: number };
export type FieldClient = { id: number; name: string };
export type FieldAppointment = {
  id: number; client_id: number; client_name: string; start: string; end: string; status: string;
};
export type FieldPage<T> = { items: T[]; next_after: number | null };
export type FieldSession = {
  id: number;
  client: FieldClient;
  end: string | null;
  elapsed_seconds: number;
  paused: boolean;
  server_time: string;
  goals: { id: number; title: string; prompts: string[] }[];
  behaviors: { id: number; name: string }[];
};
export type Tokens = { access_token: string; refresh_token: string; expires_in: number };
export type NativeChallenge = { mfa_required: true; mfa_challenge: string };
export type SavedAction = { id: number | null; ok: boolean; session_id: number };
