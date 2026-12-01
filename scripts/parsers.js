const sportCodes = [
  // more specific first
  ["WHEELCHAIRFOOTBALL", "WFB"],
  ["FLAGFOOTBALL", "FFB"],
  ["LITTLELEAGUE", "BSB"],
  ["MULTIPURPOSE", "MPPA"],
  ["MULTIUSE", "MPPA"],
  ["BASKETBALL", "BKB"],
  ["BASEBALL", "BSB"],
  ["CRICKET", "CRK"],
  ["FRISBEE", "FRS"],
  ["FOOTBALL", "FTB"],
  ["HANDBALL", "HDB"],
  ["HOCKEY", "HKY"],
  ["KICKBALL", "KBL"],
  ["LACROSSE", "LCS"],
  ["NETBALL", "NTB"],
  ["RUGBY", "RBY"],
  ["SOCCER", "SCR"],
  ["SOFTBALL", "SFB"],
  ["TENNIS", "TNS"],
  ["TRACK", "TRK"],
  ["VOLLEYBALL", "VLB"],
];

const STREET_TYPES = [
  "AVENUE",
  "AVE",
  "STREET",
  "ST",
  "ROAD",
  "RD",
  "PLACE",
  "PL",
  "BOULEVARD",
  "BLVD",
  "DRIVE",
  "DR",
  "LANE",
  "LN",
  "COURT",
  "CT",
  "TERRACE",
  "TER",
  "WAY",
  "PARKWAY",
  "PKWY",
];

// Words that say what kind of place it is, not which place:
const TYPE_WORDS = new Set([
  "park",
  "playground",
  "recreation",
  "center",
  "ballfield",
  "ballfields",
  "ball",
  "field",
  "fields",
  "plaza",
  "road",
  "jr",
  "memorial",
  "jop",
]);
// Different names for the same kind of school:
const SCHOOL_TYPES = new Set(["jhs", "is", "ms"]);
// Only ignored when nothing matches with them kept, since they can tell two
// parks apart:
const DIRECTION_WORDS = new Set(["north", "south", "east", "west"]);

function parseStreetSegment(locationStr) {
  // Street segments formatted as "X between Y and Z":
  const match = locationStr.match(/^(.+?)\s+between\s+(.+?)\s+and\s+(.+)$/i);
  if (!match) return null;
  const [, onStreet, fromStreet, toStreet] = match.map((s) => s.trim());
  return { onStreet, fromStreet, toStreet };
}

function getSportCode(sportName) {
  const normalized = sportName.toUpperCase().replace(/[\s-]+/g, ""); // remove spaces and dashes
  let bestMatch = null;
  let bestIndex = Infinity;

  for (const [phrase, code] of sportCodes) {
    const index = normalized.indexOf(phrase);
    if (index !== -1 && index < bestIndex) {
      bestIndex = index;
      bestMatch = code;
    }
  }

  return bestMatch;
}

function parseFacilityText(eventFacility) {
  if (!eventFacility) return null;

  // Identify and separate `sportName` and `fieldId` by dash or space.
  // `fieldId` can be one letter, 1-3 numbers, or 1-3 numbers and one suffix letter.
  const match = eventFacility.match(
    /^(.+?)[\s-]+(\d{1,3}[A-Za-z]?|[A-Za-z])\b/,
  );
  if (match) {
    return { sportName: match[1].trim(), fieldId: match[2] };
  }

  return { sportName: eventFacility.trim(), fieldId: null };
}

function normalizeFieldId(n) {
  if (!n) return null;
  return n
    .replace(/[^a-zA-Z0-9]/g, "") // remove spaces/dashes/punctuation
    .replace(/^0+(?=\d)/, "") // remove leading zeroes
    .toUpperCase();
}

function removeHouseNumber(street) {
  const words = street.trim().split(/\s+/);
  const startsWithNumber = /^\d+$/.test(words[0]);
  const numberIsStreetName = STREET_TYPES.includes(words[1]?.toUpperCase());
  return startsWithNumber && !numberIsStreetName
    ? words.slice(1).join(" ")
    : street;
}

function getCleanedName(name, { ignoreDirections = false } = {}) {
  return name
    .normalize("NFKD") // splits accented letters into letter + accent mark
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/['‘’`´.]/g, "") // removed, not spaced, so the word stays whole
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .split(" ")
    .filter(Boolean)
    .map((w) => (SCHOOL_TYPES.has(w) ? "ms" : w))
    .filter((w) => !TYPE_WORDS.has(w))
    .filter((w) => !(ignoreDirections && DIRECTION_WORDS.has(w)))
    .map((w) => (w.length > 3 && w.endsWith("s") ? w.slice(0, -1) : w)) // plural -> singular
    .join(" ");
}

// If a park has two names, separated by / or with one in parens, try both:
function getNameVariants(name) {
  if (!name) return [];
  return name.split("/").flatMap((part) => {
    const inParentheses = [...part.matchAll(/\(([^)]*)\)/g)].map((m) => m[1]);
    const withoutParentheses = part.replace(/\([^)]*\)/g, "");
    return [part, ...inParentheses, withoutParentheses];
  });
}

module.exports = {
  parseStreetSegment,
  getSportCode,
  parseFacilityText,
  normalizeFieldId,
  removeHouseNumber,
  getCleanedName,
  getNameVariants,
};
