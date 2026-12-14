// Where everyone's collections are stored: a Supabase project (database + sign-in + photos).
// Both values are meant to be public: the publishable key only lets people sign up and then
// reach their own rows; the database's security rules (supabase/schema.sql) do the rest.
// Never put the project's *secret* key here.

export const SUPABASE_URL = 'https://weyyepdoctxbdwihkhsi.supabase.co';
export const SUPABASE_KEY = 'sb_publishable_OXCLSTPtCHotra_MpzmaKg_7GtgvLRe'; // "Publishable key", starts with sb_publishable_
