export {
  BASIC,
  BRESLAUER_INITIATION,
  EXTINCTION_DIMER_260,
  EXTINCTION_MONOMER_260,
  GAS_CONSTANT_CAL,
  getPolymeraseProfile,
  HAIRPIN_LOOP_DG37,
  INITIATION_SANTALUCIA_1998,
  KELVIN_OFFSET,
  NEB_PHUSION,
  NEB_Q5,
  NEB_TAQ,
  NN_PARAMS_BRESLAUER_1986,
  NN_PARAMS_SANTALUCIA_1998,
  OWCZARZY_2008_COEFFS,
  POLYMERASE_PROFILES,
  SSDNA_BASE_MW_DA,
  SSDNA_OH_CORRECTION_DA,
  type NnPairParam,
} from "./nn-params";

export {
  applyOwczarzySaltCorrection,
  calculatePairTa,
  calculateQuickSelectionTm,
  calculateTm,
  computeBasicTm,
  computeBreslauer1M,
  computeExtinctionCoeff260,
  computeGcPercent,
  computeMaxHomopolymer,
  computeOligoMolecularWeight,
  computeSantaLucia1M,
  evaluateGcClamp,
  isSelfComplementary,
  normalizeOligoSequence,
  reverseComplementOligo,
  type OwczarzyRegime,
  type PairTaResult,
} from "./tm";

export {
  analyzeHairpin,
  analyzeHeteroDimer,
  analyzeSecondaryStructure,
  analyzeSelfDimer,
  type SecondaryStructureBundle,
} from "./secondary-structure";

export {
  designPcrPrimers,
  type DesignPcrOptions,
} from "./primer-design";

export {
  scanPrimerBindings,
  type PredictedAmplicon,
  type PrimerBindingHit,
  type ScanPrimerBindingsOptions,
  type ScanPrimerBindingsResult,
} from "./freezer-scan";
export {
  DEFAULT_PRIMER_HYBRIDIZATION_PARAMS,
  findPrimerBindingSites,
  type FindPrimerBindingSitesOptions,
} from "./primer-hybridization";
export * from "./bench-calculators";
export * from "./qpcr-lamp";
