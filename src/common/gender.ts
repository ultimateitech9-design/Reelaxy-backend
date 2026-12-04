const FEMALE = ['female', 'woman', 'women', 'girl', 'ladies', 'f'];
const MALE = ['male', 'man', 'men', 'boy', 'm'];
const NON_BINARY = ['non-binary', 'nonbinary', 'non binary', 'nb'];

export function isFemaleGender(gender?: string | null) {
  return FEMALE.includes(String(gender || '').trim().toLowerCase());
}

export function isNonBinaryGender(gender?: string | null) {
  return NON_BINARY.includes(String(gender || '').trim().toLowerCase());
}

/**
 * Earners: women and non-binary members (not guests) earn from calls and gifts,
 * keep invite rewards as earnings, and can withdraw. Everyone else spends coins.
 */
export function isEarner(member?: { gender?: string | null; isGuest?: boolean | null } | null) {
  return Boolean(member && !member.isGuest && (isFemaleGender(member.gender) || isNonBinaryGender(member.gender)));
}

export function hasGender(gender?: string | null) {
  const value = String(gender || '').trim().toLowerCase();
  return FEMALE.includes(value) || MALE.includes(value) || value === 'non-binary';
}
