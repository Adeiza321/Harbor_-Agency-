import { createClient } from "npm:@supabase/supabase-js@2";

// Two-factor for edge functions. These functions read data with the service key, so the database's
// own check (app_role(): a session must have passed two-factor, or be on a remembered browser, when
// the person has it set up) doesn't apply to them by itself. Asking app_role() as the caller does.
// A null answer also means the account isn't Active.
export const MFA_ERROR = "Enter your two-factor code to continue. If this keeps happening, sign out and sign in again.";

export async function passesTwoFactor(jwt: string): Promise<boolean> {
  if (!jwt) return false;
  const asUser = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
    global: { headers: { Authorization: "Bearer " + jwt } },
    auth: { persistSession: false },
  });
  const { data, error } = await asUser.rpc("app_role");
  return !error && !!data;
}
