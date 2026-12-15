/**
 * How far each kind of aircraft can fly and roughly how much it takes, for the hubs board's route ideas (services/routePlanner.ts). Neither FsHub nor
 * Aeroconomy gives a range, so these are round, on-the-safe-side figures for a normal full load, not any one aircraft's chart. The capacity is only used
 * where Aeroconomy does not give the aircraft's own.
 */

/** Range in nautical miles with a normal full passenger load. */
const RANGE: Record<string, number> = {
  A19N: 3700, A20N: 3400, A21N: 4000, A306: 4000, A318: 3100, A319: 3700, A320: 3300, A321: 3200, A332: 7000, A333: 6000, A338: 8000, A339: 7200,
  A342: 6700, A343: 7200, A345: 8700, A346: 7500, A359: 8000, A35K: 8400, A388: 7900, B37M: 3800, B38M: 3500, B39M: 3300, B3XM: 3100, B712: 2000,
  B736: 3000, B737: 3000, B738: 2900, B739: 2900, B744: 7200, B748: 7700, B752: 3900, B753: 3400, B763: 5900, B764: 5600, B772: 5200, B77L: 8500,
  B77W: 7300, B778: 8700, B779: 7200, B788: 7300, B789: 7500, B78X: 6300, BCS1: 3400, BCS3: 3300, DC10: 5300, MD11: 6500, MD82: 2000, MD83: 2500,
  CRJ1: 1600, CRJ2: 1650, CRJ7: 1400, CRJ9: 1500, CRJX: 1600, E135: 1700, E145: 1500, E170: 2000, E175: 2100, E75L: 2100, E75S: 2100, E190: 2400,
  E195: 2300, E290: 2800, E295: 2400, F100: 1600, RJ70: 1400, RJ85: 1300, RJ1H: 1250, B461: 1500, B462: 1350, B463: 1300, SU95: 1600,
  AT43: 700, AT45: 700, AT72: 800, AT75: 800, AT76: 800, DH8A: 1000, DH8B: 1000, DH8C: 850, DH8D: 1100, SF34: 850, B190: 700, JS32: 600, JS41: 700,
  SB20: 1400, D328: 900, E120: 800, C208: 900, DHC6: 700, PC12: 1600, TBM8: 1400, TBM9: 1600, BE20: 1400, BE9L: 1000, B350: 1600, BE58: 1200,
  C172: 550, C182: 800, SR22: 900, DA40: 650, DA42: 1000, DA62: 1100, PA28: 550,
  E50P: 1100, E55P: 1900, C25A: 1300, C25B: 1700, C25C: 1900, C510: 1100, C525: 1200, C550: 1700, C560: 1700, C56X: 1800, C680: 2700, C68A: 2700,
  C700: 3300, C750: 3000, CL30: 3000, CL35: 3100, CL60: 3600, GLEX: 5800, GL7T: 7000, GLF4: 4200, GLF5: 6400, GLF6: 6800, F900: 3900, F2TH: 3400,
  FA50: 3000, FA7X: 5800, FA8X: 6300, LJ35: 1900, LJ45: 1900, HDJT: 1100, SF50: 1000, PC24: 1900,
};

/** Freighters carry their full load less far than passengers. Types not listed here fly seven tenths of the passenger figure when fitted for cargo. */
const CARGO_RANGE: Record<string, number> = { A306: 2700, A321: 2200, A332: 4000, B737: 2000, B738: 2000, B744: 4400, B748: 4300, B752: 3100, B763: 3200, B77L: 4900, MD11: 3900, C208: 900, AT72: 800, AT76: 800 };

const PAX: Record<string, number> = {
  A19N: 150, A20N: 180, A21N: 220, A306: 270, A318: 130, A319: 150, A320: 180, A321: 220, A332: 290, A333: 330, A339: 330, A343: 300, A346: 380,
  A359: 330, A35K: 390, A388: 555, B37M: 160, B38M: 189, B39M: 200, B736: 130, B737: 148, B738: 189, B739: 200, B744: 416, B748: 450, B752: 200,
  B753: 240, B763: 260, B764: 300, B772: 350, B77L: 320, B77W: 396, B788: 250, B789: 290, B78X: 330, BCS1: 125, BCS3: 150, DC10: 280, MD11: 300,
  MD82: 160, MD83: 160, CRJ1: 50, CRJ2: 50, CRJ7: 70, CRJ9: 90, CRJX: 100, E135: 37, E145: 50, E170: 72, E175: 80, E75L: 80, E75S: 80, E190: 100,
  E195: 120, E290: 106, E295: 136, F100: 100, RJ70: 80, RJ85: 100, RJ1H: 110, SU95: 98, AT43: 46, AT45: 48, AT72: 70, AT75: 70, AT76: 72, DH8A: 37,
  DH8B: 39, DH8C: 50, DH8D: 78, SF34: 34, B190: 19, JS32: 19, JS41: 30, SB20: 50, D328: 32, E120: 30, C208: 12, DHC6: 19, PC12: 9, TBM8: 5, TBM9: 5,
  BE20: 8, BE9L: 6, B350: 9, BE58: 5, C172: 3, C182: 3, SR22: 3, DA40: 3, DA42: 3, DA62: 5, PA28: 3,
};

const CARGO_KG: Record<string, number> = { A306: 45_000, A321: 27_000, A332: 65_000, B737: 18_000, B738: 23_000, B744: 112_000, B748: 134_000, B752: 32_000, B763: 52_000, B77L: 102_000, MD11: 90_000, AT72: 8_000, AT76: 8_000, C208: 1_400 };

const key = (type: string): string => type.trim().toUpperCase();

/** How far this type flies with a full load, fitted for passengers or for cargo; null for a type the bot has no figure for. */
export function rangeFor(type: string, kind: 'passengers' | 'cargo' = 'passengers'): number | null {
  const t = key(type);
  const pax = RANGE[t];
  if (kind === 'passengers') return pax ?? null;
  return CARGO_RANGE[t] ?? (pax === undefined ? null : Math.round(pax * 0.7));
}

/** A typical capacity (passengers, or kilograms of cargo) for a type, when Aeroconomy does not give the aircraft's own. */
export function typicalCapacity(type: string, kind: 'passengers' | 'cargo' = 'passengers'): number | null {
  return (kind === 'passengers' ? PAX : CARGO_KG)[key(type)] ?? null;
}
