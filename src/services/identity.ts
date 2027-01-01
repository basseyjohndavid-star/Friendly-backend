import { HttpError } from '../errors';

const RESERVED = ['admin', 'administrator', 'support', 'root', 'mod', 'moderator', 'freendly', 'friendly', 'system'];
// Matched anywhere in the name, ignoring spaces and common letter swaps.
const PROHIBITED = ['fuck', 'shit', 'bitch', 'cunt', 'dick', 'pussy', 'porn', 'sex', 'nude', 'rape', 'nigger', 'faggot', 'whore', 'slut', 'ashawo', 'mumu', 'olodo', 'kill'];
const CONTACT = /@|https?:|www\.|\.(com|ng|net|org)\b|\d[\s_-]*(\d[\s_-]*){5,}|\b(whatsapp|telegram|snapchat|snap|insta|instagram|ig|tiktok|gmail|yahoo|phone|call me)\b/i;

/** Public names stay pseudonymous: no contact details, slurs or official-sounding names. */
export function checkPublicName(raw: string): string {
  const name = raw.trim().replace(/\s+/g, ' ');
  if (name.length < 3 || name.length > 24) throw new HttpError(400, 'Use 3 to 24 characters');
  if (CONTACT.test(name.replace(/_/g, ' '))) throw new HttpError(400, 'Names cannot contain phone numbers, emails, links or social handles');
  if (!/^[a-zA-Z0-9 _-]+$/.test(name)) throw new HttpError(400, 'Use letters, numbers, spaces, hyphens and underscores only');
  const flat = name.toLowerCase().replace(/[ _-]/g, '').replace(/0/g, 'o').replace(/1/g, 'i').replace(/3/g, 'e').replace(/5/g, 's');
  if (RESERVED.includes(flat)) throw new HttpError(400, 'That name is reserved');
  if (PROHIBITED.some((word) => flat.includes(word))) throw new HttpError(400, 'That name is not allowed');
  return name;
}
