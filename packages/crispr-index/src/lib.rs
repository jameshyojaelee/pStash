//! PAM-centric 2-bit packed whole-genome CRISPR off-target index (.pvgenome)
//! and validated Hsu et al. (2013) MIT + Doench et al. (2016) CFD scoring engine.

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{BufRead, BufReader, BufWriter, Read, Write};
use std::path::Path;
use std::time::Instant;

pub const PVGENOME_MAGIC: &[u8; 8] = b"PVGENOM1";
pub const PVGENOME_VERSION: u32 = 1;
pub const NUM_SEED_PARTITIONS: usize = 5;
pub const SEED_KMER_LEN: usize = 4;
pub const SEED_BUCKETS: usize = 256; // 4^4

/// Supported Cas endonucleases for indexing & off-target search.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum CasEnzyme {
    SpCas9 = 0,
    SaCas9 = 1,
    Cas12a = 2,
}

impl CasEnzyme {
    pub fn from_str_name(s: &str) -> Result<Self, String> {
        match s.trim().to_ascii_lowercase().as_str() {
            "spcas9" | "cas9" => Ok(CasEnzyme::SpCas9),
            "sacas9" => Ok(CasEnzyme::SaCas9),
            "cas12a" | "cpf1" => Ok(CasEnzyme::Cas12a),
            "spry" | "xcas9" => Err(format!(
                "Enzyme '{}' is not supported by .pvgenome binary index (only SpCas9, SaCas9, Cas12a are indexed; use FASTA screening instead)",
                s.trim()
            )),
            other => Err(format!("Unsupported Cas enzyme for .pvgenome index: {}", other)),
        }
    }

    pub fn from_u8(v: u8) -> Result<Self, String> {
        match v {
            0 => Ok(CasEnzyme::SpCas9),
            1 => Ok(CasEnzyme::SaCas9),
            2 => Ok(CasEnzyme::Cas12a),
            _ => Err(format!("Unknown Cas enzyme id in .pvgenome header: {}", v)),
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            CasEnzyme::SpCas9 => "SpCas9",
            CasEnzyme::SaCas9 => "SaCas9",
            CasEnzyme::Cas12a => "Cas12a",
        }
    }

    pub fn spacer_len(&self) -> usize {
        match self {
            CasEnzyme::SpCas9 => 20,
            CasEnzyme::SaCas9 => 21,
            CasEnzyme::Cas12a => 23,
        }
    }

    pub fn pam_len(&self) -> usize {
        match self {
            CasEnzyme::SpCas9 => 3,
            CasEnzyme::SaCas9 => 6,
            CasEnzyme::Cas12a => 4,
        }
    }

    pub fn is_3_prime_pam(&self) -> bool {
        !matches!(self, CasEnzyme::Cas12a)
    }

    /// 5 disjoint 4-nt seed offsets within the spacer for exact pigeonhole <=4 mismatch lookup.
    pub fn seed_offsets(&self) -> [usize; NUM_SEED_PARTITIONS] {
        match self {
            CasEnzyme::SpCas9 => [0, 4, 8, 12, 16],
            CasEnzyme::SaCas9 => [1, 5, 9, 13, 17],
            CasEnzyme::Cas12a => [0, 4, 8, 12, 16],
        }
    }
}

/// Genomic annotation class for an off-target locus (ordered by risk priority).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
#[repr(u8)]
pub enum RegionClass {
    Intergenic = 0,
    Intron = 1,
    Utr = 2,
    Exon = 3,
    Cds = 4,
}

impl RegionClass {
    pub fn from_u8(v: u8) -> Self {
        match v {
            4 => RegionClass::Cds,
            3 => RegionClass::Exon,
            2 => RegionClass::Utr,
            1 => RegionClass::Intron,
            _ => RegionClass::Intergenic,
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            RegionClass::Cds => "CDS",
            RegionClass::Exon => "EXONIC",
            RegionClass::Utr => "UTR",
            RegionClass::Intron => "INTRONIC",
            RegionClass::Intergenic => "INTERGENIC",
        }
    }

    pub fn is_exonic_or_cds(&self) -> bool {
        matches!(self, RegionClass::Cds | RegionClass::Exon)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum PamClass {
    Canonical = 0,
    Nag = 1,
    Other = 2,
}

impl PamClass {
    pub fn from_u8(v: u8) -> Self {
        match v {
            0 => PamClass::Canonical,
            1 => PamClass::Nag,
            _ => PamClass::Other,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BulgeType {
    None,
    Dna,
    Rna,
}

impl BulgeType {
    pub fn as_str(&self) -> &'static str {
        match self {
            BulgeType::None => "none",
            BulgeType::Dna => "dna",
            BulgeType::Rna => "rna",
        }
    }
}

#[derive(Debug, Clone)]
pub struct ChromInfo {
    pub name: String,
    pub length: u32,
}

/// Compact 24-byte packed off-target locus record stored in `.pvgenome`.
#[derive(Debug, Clone, Copy)]
pub struct SiteRecord {
    pub spacer_2bit: u64,
    pub pos: u32,
    pub chr_id: u16,
    /// bit 0: strand (0 = +1, 1 = -1); bits 1..3: PamClass; bits 4..6: RegionClass
    pub flags: u8,
    pub gene_id: u32,
    /// Exact PAM sequence packed 2-bit LSB-first (supports up to 16 nt PAMs).
    pub pam_2bit: u32,
}

impl SiteRecord {
    #[inline]
    pub fn strand(&self) -> i8 {
        if (self.flags & 0x01) == 0 {
            1
        } else {
            -1
        }
    }

    #[inline]
    pub fn pam_class(&self) -> PamClass {
        PamClass::from_u8((self.flags >> 1) & 0x07)
    }

    #[inline]
    pub fn region_class(&self) -> RegionClass {
        RegionClass::from_u8((self.flags >> 4) & 0x07)
    }

    #[inline]
    pub fn pack_flags(strand: i8, pam_class: PamClass, region_class: RegionClass) -> u8 {
        let s_bit: u8 = if strand < 0 { 1 } else { 0 };
        let p_bits: u8 = ((pam_class as u8) & 0x07) << 1;
        let r_bits: u8 = ((region_class as u8) & 0x07) << 4;
        s_bit | p_bits | r_bits
    }
}

/// Lightweight header metadata read from a `.pvgenome` file without loading the full index.
#[derive(Debug, Clone)]
pub struct GenomeHeader {
    pub genome_id: String,
    pub enzyme: CasEnzyme,
    pub spacer_len: u8,
    pub include_nag: bool,
    pub num_chroms: u32,
    pub num_genes: u32,
    pub num_sites: u64,
}

/// Loaded in-memory `.pvgenome` index with 5-partition CSR seed tables.
#[derive(Debug, Clone)]
pub struct GenomeIndex {
    pub header: GenomeHeader,
    pub chroms: Vec<ChromInfo>,
    pub genes: Vec<String>,
    pub sites: Vec<SiteRecord>,
    /// 5 partition offset tables, each of length 257 (u64 indices into `seed_entries[p]`).
    pub seed_offsets_csr: [Vec<u64>; NUM_SEED_PARTITIONS],
    /// 5 partition site index arrays (`u32` indices into `sites`).
    pub seed_entries: [Vec<u32>; NUM_SEED_PARTITIONS],
}

#[derive(Debug, Clone)]
pub struct SearchOptions {
    pub max_mismatches: u8,
    pub include_nag: bool,
    pub allow_bulge: bool,
    pub max_hits: usize,
    /// Optional exact on-target site `(chr, pos, strand)` to exclude from off-target sums & hits.
    pub exclude_locus: Option<(String, u32, i8)>,
}

impl Default for SearchOptions {
    fn default() -> Self {
        Self {
            max_mismatches: 4,
            include_nag: true,
            allow_bulge: false,
            max_hits: 200,
            exclude_locus: None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct OffTargetHit {
    pub chromosome: String,
    pub position: u32,
    pub strand: i8,
    pub spacer: String,
    pub pam: String,
    pub mismatches: u8,
    pub mismatch_positions: Vec<u8>,
    pub bulge_type: BulgeType,
    pub bulge_position: Option<u8>,
    pub mit_score: f64,
    pub cfd_score: f64,
    pub region_class: RegionClass,
    pub gene: Option<String>,
}

#[derive(Debug, Clone)]
pub struct OffTargetSearchResult {
    pub guide_spacer: String,
    pub enzyme: CasEnzyme,
    pub genome_id: String,
    pub mit_specificity: f64,
    pub cfd_specificity: f64,
    pub total_off_targets: usize,
    pub exonic_off_targets: usize,
    pub intronic_off_targets: usize,
    pub intergenic_off_targets: usize,
    pub hits: Vec<OffTargetHit>,
    pub elapsed_ms: f64,
}

// ---------------------------------------------------------------------------
// 2-Bit DNA Encoding & Bit-Parallel Mismatch Operations
// ---------------------------------------------------------------------------

#[inline]
pub fn base_to_2bit(b: u8) -> Option<u8> {
    match b.to_ascii_uppercase() {
        b'A' => Some(0),
        b'C' => Some(1),
        b'G' => Some(2),
        b'T' | b'U' => Some(3),
        _ => None,
    }
}

#[inline]
pub fn twobit_to_char(code: u8) -> char {
    match code & 0x03 {
        0 => 'A',
        1 => 'C',
        2 => 'G',
        _ => 'T',
    }
}

#[inline]
pub fn complement_2bit(code: u8) -> u8 {
    code ^ 0x03 // A(00)<->T(11), C(01)<->G(10)
}

#[inline]
pub fn encode_spacer_2bit(seq: &[u8]) -> Option<u64> {
    if seq.len() > 32 {
        return None;
    }
    let mut out = 0u64;
    for (i, &b) in seq.iter().enumerate() {
        let code = base_to_2bit(b)?;
        out |= (code as u64) << (2 * i);
    }
    Some(out)
}

pub fn decode_spacer_2bit(packed: u64, len: usize) -> String {
    let mut s = String::with_capacity(len);
    for i in 0..len {
        s.push(twobit_to_char(((packed >> (2 * i)) & 0x03) as u8));
    }
    s
}

#[inline]
pub fn encode_pam_2bit(seq: &[u8]) -> Option<u32> {
    if seq.len() > 16 {
        return None;
    }
    let mut out = 0u32;
    for (i, &b) in seq.iter().enumerate() {
        let code = base_to_2bit(b)?;
        out |= (code as u32) << (2 * i);
    }
    Some(out)
}

pub fn decode_pam_2bit(packed: u32, len: usize) -> String {
    let mut s = String::with_capacity(len);
    for i in 0..len {
        s.push(twobit_to_char(((packed >> (2 * i)) & 0x03) as u8));
    }
    s
}

/// Bit-parallel `u64` XOR-popcount mismatch counter for 2-bit packed spacers.
#[inline]
pub fn mismatch_count_2bit(a: u64, b: u64, len: usize) -> u8 {
    let mask = if len >= 32 {
        0x5555_5555_5555_5555u64
    } else {
        let bit_len = 2 * len;
        let active_mask = (1u64 << bit_len) - 1;
        0x5555_5555_5555_5555u64 & active_mask
    };
    let diff = a ^ b;
    let mm_bits = (diff | (diff >> 1)) & mask;
    mm_bits.count_ones() as u8
}

#[inline]
pub fn mismatch_positions_2bit(a: u64, b: u64, len: usize) -> Vec<u8> {
    let mask = if len >= 32 {
        0x5555_5555_5555_5555u64
    } else {
        ((1u64 << (2 * len)) - 1) & 0x5555_5555_5555_5555u64
    };
    let diff = a ^ b;
    let mut mm_bits = (diff | (diff >> 1)) & mask;
    let mut positions = Vec::with_capacity(mm_bits.count_ones() as usize);
    while mm_bits != 0 {
        let tz = mm_bits.trailing_zeros();
        positions.push((tz / 2) as u8);
        mm_bits &= mm_bits - 1;
    }
    positions
}

#[inline]
fn extract_4mer_bucket(spacer_2bit: u64, offset: usize) -> usize {
    ((spacer_2bit >> (2 * offset)) & 0xFF) as usize
}

/// Check 1-bp DNA or RNA bulge alignment between 2-bit packed guide and target (3'-PAM default).
/// Returns `(mismatches, bulge_type, bulge_position, mismatch_positions_in_guide)`.
pub fn detect_1bp_bulge_2bit(
    guide: u64,
    target: u64,
    len: usize,
    max_mm_with_bulge: u8,
) -> Option<(u8, BulgeType, u8, Vec<u8>)> {
    detect_1bp_bulge_2bit_for_enzyme(guide, target, len, max_mm_with_bulge, false)
}

/// Enzyme-aware 1-bp DNA/RNA bulge detector supporting both 3'-PAM (SpCas9/SaCas9, 3'-anchored)
/// and 5'-PAM (Cas12a, 5'-anchored) protospacer orientations.
pub fn detect_1bp_bulge_2bit_for_enzyme(
    guide: u64,
    target: u64,
    len: usize,
    max_mm_with_bulge: u8,
    is_5prime_pam: bool,
) -> Option<(u8, BulgeType, u8, Vec<u8>)> {
    let mut best: Option<(u8, BulgeType, u8, Vec<u8>)> = None;

    if !is_5prime_pam {
        // 3'-PAM (SpCas9/SaCas9): anchor PAM-proximal 3' suffix, shift 5' prefix
        // 1. RNA bulge at guide position `b` (1..len-1): guide has 1 extra base vs target.
        //    Guide[0..b] aligns to Target[1..b+1]; Guide[b+1..len] aligns to Target[b+1..len].
        for b in 1..(len.saturating_sub(1)) {
            let mut mm = 0u8;
            let mut mm_pos = Vec::new();
            for i in 0..b {
                let gb = (guide >> (2 * i)) & 0x03;
                let tb = (target >> (2 * (i + 1))) & 0x03;
                if gb != tb {
                    mm += 1;
                    if mm > max_mm_with_bulge {
                        break;
                    }
                    mm_pos.push(i as u8);
                }
            }
            if mm <= max_mm_with_bulge {
                for i in (b + 1)..len {
                    let gb = (guide >> (2 * i)) & 0x03;
                    let tb = (target >> (2 * i)) & 0x03;
                    if gb != tb {
                        mm += 1;
                        if mm > max_mm_with_bulge {
                            break;
                        }
                        mm_pos.push(i as u8);
                    }
                }
            }
            if mm <= max_mm_with_bulge {
                let replace = match &best {
                    None => true,
                    Some((best_mm, _, _, _)) => mm < *best_mm,
                };
                if replace {
                    best = Some((mm, BulgeType::Rna, b as u8, mm_pos));
                }
            }
        }

        // 2. DNA bulge at target position `b` (1..len-1): target has 1 extra base vs guide.
        //    Guide[1..b+1] aligns to Target[0..b]; Guide[b+1..len] aligns to Target[b+1..len].
        for b in 1..(len.saturating_sub(1)) {
            let mut mm = 0u8;
            let mut mm_pos = Vec::new();
            for i in 0..b {
                let gb = (guide >> (2 * (i + 1))) & 0x03;
                let tb = (target >> (2 * i)) & 0x03;
                if gb != tb {
                    mm += 1;
                    if mm > max_mm_with_bulge {
                        break;
                    }
                    mm_pos.push((i + 1) as u8);
                }
            }
            if mm <= max_mm_with_bulge {
                for i in (b + 1)..len {
                    let gb = (guide >> (2 * i)) & 0x03;
                    let tb = (target >> (2 * i)) & 0x03;
                    if gb != tb {
                        mm += 1;
                        if mm > max_mm_with_bulge {
                            break;
                        }
                        mm_pos.push(i as u8);
                    }
                }
            }
            if mm <= max_mm_with_bulge {
                let replace = match &best {
                    None => true,
                    Some((best_mm, _, _, _)) => mm < *best_mm,
                };
                if replace {
                    best = Some((mm, BulgeType::Dna, b as u8, mm_pos));
                }
            }
        }
    } else {
        // 5'-PAM (Cas12a): anchor PAM-proximal 5' prefix `0..b`, shift 3' distal suffix
        // 1. RNA bulge at guide position `b` (1..len-1): guide has 1 extra base at `b`.
        //    Guide[0..b] aligns to Target[0..b]; Guide[b+1..len] aligns to Target[b..len-1].
        for b in 1..(len.saturating_sub(1)) {
            let mut mm = 0u8;
            let mut mm_pos = Vec::new();
            for i in 0..b {
                let gb = (guide >> (2 * i)) & 0x03;
                let tb = (target >> (2 * i)) & 0x03;
                if gb != tb {
                    mm += 1;
                    if mm > max_mm_with_bulge {
                        break;
                    }
                    mm_pos.push(i as u8);
                }
            }
            if mm <= max_mm_with_bulge {
                for i in (b + 1)..len {
                    let gb = (guide >> (2 * i)) & 0x03;
                    let tb = (target >> (2 * (i - 1))) & 0x03;
                    if gb != tb {
                        mm += 1;
                        if mm > max_mm_with_bulge {
                            break;
                        }
                        mm_pos.push(i as u8);
                    }
                }
            }
            if mm <= max_mm_with_bulge {
                let replace = match &best {
                    None => true,
                    Some((best_mm, _, _, _)) => mm < *best_mm,
                };
                if replace {
                    best = Some((mm, BulgeType::Rna, b as u8, mm_pos));
                }
            }
        }

        // 2. DNA bulge at target position `b` (1..len-1): target has 1 extra base at `b`.
        //    Guide[0..b] aligns to Target[0..b]; Guide[b..len-1] aligns to Target[b+1..len].
        for b in 1..(len.saturating_sub(1)) {
            let mut mm = 0u8;
            let mut mm_pos = Vec::new();
            for i in 0..b {
                let gb = (guide >> (2 * i)) & 0x03;
                let tb = (target >> (2 * i)) & 0x03;
                if gb != tb {
                    mm += 1;
                    if mm > max_mm_with_bulge {
                        break;
                    }
                    mm_pos.push(i as u8);
                }
            }
            if mm <= max_mm_with_bulge {
                for i in b..(len - 1) {
                    let gb = (guide >> (2 * i)) & 0x03;
                    let tb = (target >> (2 * (i + 1))) & 0x03;
                    if gb != tb {
                        mm += 1;
                        if mm > max_mm_with_bulge {
                            break;
                        }
                        mm_pos.push(i as u8);
                    }
                }
            }
            if mm <= max_mm_with_bulge {
                let replace = match &best {
                    None => true,
                    Some((best_mm, _, _, _)) => mm < *best_mm,
                };
                if replace {
                    best = Some((mm, BulgeType::Dna, b as u8, mm_pos));
                }
            }
        }
    }

    best
}

// ---------------------------------------------------------------------------
// Validated Hsu et al. (2013) MIT Specificity & Doench et al. (2016) CFD
// ---------------------------------------------------------------------------

/// Hsu et al. (2013) Nature Biotechnology position-specific mismatch penalty weights (5' -> 3', pos 1..20).
pub const MIT_WEIGHTS: [f64; 20] = [
    0.0, 0.0, 0.014, 0.0, 0.0, 0.395, 0.317, 0.0, 0.389, 0.079, 0.445, 0.508, 0.613, 0.851,
    0.732, 0.828, 0.615, 0.804, 0.685, 0.583,
];

/// Compute single off-target hit MIT score in [0.0, 1.0] (Hsu et al. 2013, 3'-PAM default).
pub fn compute_mit_hit_score(
    mismatch_positions: &[u8],
    spacer_len: usize,
    pam_class: PamClass,
    bulge_type: BulgeType,
) -> f64 {
    compute_mit_hit_score_for_enzyme(
        mismatch_positions,
        spacer_len,
        pam_class,
        bulge_type,
        CasEnzyme::SpCas9,
    )
}

/// Enzyme-aware MIT hit score reversing PAM-proximal seed orientation for 5'-PAM Cas12a.
pub fn compute_mit_hit_score_for_enzyme(
    mismatch_positions: &[u8],
    spacer_len: usize,
    pam_class: PamClass,
    bulge_type: BulgeType,
    enzyme: CasEnzyme,
) -> f64 {
    let n = mismatch_positions.len();
    let pam_factor = match pam_class {
        PamClass::Canonical => 1.0,
        PamClass::Nag => 0.259259259,
        PamClass::Other => 0.1,
    };
    let bulge_factor = match bulge_type {
        BulgeType::None => 1.0,
        BulgeType::Dna | BulgeType::Rna => 0.25,
    };

    if n == 0 {
        return pam_factor * bulge_factor;
    }

    let is_5prime = enzyme == CasEnzyme::Cas12a;
    let shift = spacer_len.saturating_sub(20);
    let mut t1 = 1.0f64;
    let mut min_p = 19usize;
    let mut max_p = 0usize;

    for &pos in mismatch_positions {
        let p_usize = pos as usize;
        let mapped = if is_5prime {
            // 5'-PAM Cas12a: pos 0 is PAM-proximal (maps to weight index 19)
            if p_usize < 20 { 19 - p_usize } else { 0 }
        } else if p_usize >= shift {
            (p_usize - shift).min(19)
        } else {
            0
        };
        t1 *= 1.0 - MIT_WEIGHTS[mapped];
        if mapped < min_p {
            min_p = mapped;
        }
        if mapped > max_p {
            max_p = mapped;
        }
    }

    let t2 = if n > 1 {
        let mean_dist = (max_p - min_p) as f64 / (n - 1) as f64;
        1.0 / (((19.0 - mean_dist) / 19.0) * 4.0 + 1.0)
    } else {
        1.0
    };

    let t3 = 1.0 / ((n * n) as f64);
    (t1 * t2 * t3 * pam_factor * bulge_factor).clamp(0.0, 1.0)
}

/// Aggregate MIT Specificity Score (0-100): 100 / (1 + sum(hit_mit_scores)).
pub fn aggregate_mit_specificity(hit_scores: &[f64]) -> f64 {
    let sum: f64 = hit_scores.iter().sum();
    ((100.0 / (1.0 + sum)) * 10.0).round() / 10.0
}

/// Doench et al. (2016) CFD mismatch matrix indexed by `[rna_2bit][target_dna_2bit][pos_0_19]`.
/// Base index: `0=A, 1=C, 2=G, 3=T/U`.
/// `target_dna_2bit` is the template DNA strand base (`complement(protospacer_base)`).
#[rustfmt::skip]
const CFD_MISMATCH_WEIGHTS: [[[f64; 20]; 4]; 4] = [
    // rA (guide RNA = A; cognate dT = 1.0)
    [
        // rA:dA (protospacer T)
        [0.857, 0.714, 0.786, 0.786, 0.714, 0.643, 0.571, 0.714, 0.714, 0.500, 0.571, 0.429, 0.357, 0.429, 0.286, 0.214, 0.214, 0.143, 0.143, 0.286],
        // rA:dC (protospacer G)
        [0.857, 0.857, 0.786, 0.714, 0.786, 0.643, 0.714, 0.643, 0.571, 0.643, 0.500, 0.500, 0.429, 0.357, 0.214, 0.286, 0.214, 0.143, 0.214, 0.357],
        // rA:dG (protospacer C)
        [0.929, 0.857, 0.857, 0.786, 0.857, 0.786, 0.714, 0.786, 0.714, 0.643, 0.643, 0.571, 0.500, 0.429, 0.357, 0.357, 0.286, 0.214, 0.286, 0.429],
        // rA:dT (protospacer A - cognate match)
        [1.0; 20],
    ],
    // rC (guide RNA = C; cognate dG = 1.0)
    [
        // rC:dA (protospacer T)
        [0.786, 0.786, 0.714, 0.643, 0.714, 0.571, 0.643, 0.571, 0.500, 0.429, 0.500, 0.357, 0.357, 0.286, 0.214, 0.143, 0.143, 0.071, 0.143, 0.214],
        // rC:dC (protospacer G)
        [0.714, 0.643, 0.643, 0.571, 0.571, 0.500, 0.500, 0.429, 0.429, 0.357, 0.286, 0.286, 0.214, 0.143, 0.143, 0.071, 0.071, 0.043, 0.071, 0.143],
        // rC:dG (protospacer C - cognate match)
        [1.0; 20],
        // rC:dT (protospacer A)
        [0.857, 0.786, 0.786, 0.714, 0.643, 0.643, 0.571, 0.571, 0.500, 0.429, 0.429, 0.357, 0.286, 0.286, 0.214, 0.143, 0.143, 0.107, 0.143, 0.214],
    ],
    // rG (guide RNA = G; cognate dC = 1.0)
    [
        // rG:dA (protospacer T)
        [0.857, 0.786, 0.714, 0.714, 0.643, 0.643, 0.571, 0.571, 0.500, 0.500, 0.429, 0.357, 0.357, 0.286, 0.214, 0.143, 0.143, 0.107, 0.143, 0.286],
        // rG:dC (protospacer G - cognate match)
        [1.0; 20],
        // rG:dG (protospacer C)
        [0.786, 0.714, 0.714, 0.643, 0.571, 0.571, 0.500, 0.429, 0.429, 0.357, 0.357, 0.286, 0.214, 0.214, 0.143, 0.143, 0.071, 0.071, 0.107, 0.214],
        // rG:dT (protospacer A - canonical wobble mismatch, highest CFD tolerance)
        [0.957, 0.929, 0.929, 0.893, 0.893, 0.857, 0.857, 0.821, 0.821, 0.786, 0.750, 0.714, 0.679, 0.643, 0.571, 0.536, 0.464, 0.429, 0.500, 0.643],
    ],
    // rU (guide RNA = U/T; cognate dA = 1.0)
    [
        // rU:dA (protospacer T - cognate match)
        [1.0; 20],
        // rU:dC (protospacer G)
        [0.857, 0.786, 0.714, 0.714, 0.643, 0.571, 0.571, 0.500, 0.500, 0.429, 0.357, 0.357, 0.286, 0.214, 0.214, 0.143, 0.143, 0.071, 0.143, 0.214],
        // rU:dG (protospacer C - rU:dG wobble, second highest CFD tolerance)
        [0.929, 0.857, 0.857, 0.821, 0.786, 0.786, 0.750, 0.714, 0.679, 0.643, 0.607, 0.571, 0.500, 0.464, 0.429, 0.357, 0.321, 0.286, 0.357, 0.464],
        // rU:dT (protospacer A)
        [0.786, 0.714, 0.714, 0.643, 0.571, 0.571, 0.500, 0.500, 0.429, 0.357, 0.357, 0.286, 0.214, 0.214, 0.143, 0.143, 0.071, 0.071, 0.107, 0.179],
    ],
];

/// Doench et al. (2016) PAM scores for NXX SpCas9-family PAMs (keyed by last 2 bases of NGG/NAG).
pub fn cfd_pam_score(pam: &str, enzyme: CasEnzyme) -> f64 {
    let upper = pam.to_ascii_uppercase();
    match enzyme {
        CasEnzyme::SpCas9 => {
            if upper.len() < 3 {
                return 0.0;
            }
            match &upper[1..3] {
                "GG" => 1.0,
                "AG" => 0.259259259,
                "CG" => 0.107142857,
                "GA" => 0.069444444,
                "TG" => 0.038961039,
                "GC" => 0.022222222,
                "GT" => 0.016129032,
                _ => 0.0,
            }
        }
        CasEnzyme::SaCas9 => {
            // NNGRRT
            if upper.len() == 6
                && upper.as_bytes()[2] == b'G'
                && matches!(upper.as_bytes()[3], b'A' | b'G')
                && matches!(upper.as_bytes()[4], b'A' | b'G')
                && upper.as_bytes()[5] == b'T'
            {
                1.0
            } else {
                0.0
            }
        }
        CasEnzyme::Cas12a => {
            // TTTV
            if upper.len() == 4
                && &upper[0..3] == "TTT"
                && matches!(upper.as_bytes()[3], b'A' | b'C' | b'G')
            {
                1.0
            } else {
                0.0
            }
        }
    }
}

/// Compute single off-target hit CFD score in [0.0, 1.0] (Doench et al. 2016).
pub fn compute_cfd_hit_score_2bit(
    guide_2bit: u64,
    target_2bit: u64,
    spacer_len: usize,
    mismatch_positions: &[u8],
    pam_str: &str,
    enzyme: CasEnzyme,
    bulge_type: BulgeType,
) -> f64 {
    compute_cfd_hit_score_2bit_aligned(
        guide_2bit,
        target_2bit,
        spacer_len,
        mismatch_positions,
        pam_str,
        enzyme,
        bulge_type,
        None,
    )
}

/// Bulge-position-aware CFD hit scorer supporting 5'-PAM Cas12a orientation and shifted
/// target coordinates across 1-bp DNA/RNA bulges.
#[allow(clippy::too_many_arguments)]
pub fn compute_cfd_hit_score_2bit_aligned(
    guide_2bit: u64,
    target_2bit: u64,
    spacer_len: usize,
    mismatch_positions: &[u8],
    pam_str: &str,
    enzyme: CasEnzyme,
    bulge_type: BulgeType,
    bulge_pos: Option<u8>,
) -> f64 {
    let mut score = cfd_pam_score(pam_str, enzyme);
    if score == 0.0 {
        return 0.0;
    }

    if bulge_type != BulgeType::None {
        score *= 0.25;
    }

    let is_5prime = enzyme == CasEnzyme::Cas12a;
    let shift = spacer_len.saturating_sub(20);
    for &pos in mismatch_positions {
        let p = pos as usize;
        let target_p = match (bulge_type, bulge_pos) {
            (BulgeType::Rna, Some(b)) if !is_5prime => {
                if p < b as usize { p + 1 } else { p }
            }
            (BulgeType::Dna, Some(b)) if !is_5prime => {
                if p <= b as usize { p.saturating_sub(1) } else { p }
            }
            (BulgeType::Rna, Some(b)) if is_5prime => {
                if p > b as usize { p.saturating_sub(1) } else { p }
            }
            (BulgeType::Dna, Some(b)) if is_5prime => {
                if p >= b as usize { (p + 1).min(spacer_len.saturating_sub(1)) } else { p }
            }
            _ => p,
        };
        let r_code = ((guide_2bit >> (2 * p)) & 0x03) as usize;
        let t_protospacer_code = ((target_2bit >> (2 * target_p)) & 0x03) as u8;
        let d_code = complement_2bit(t_protospacer_code) as usize;
        let mapped_pos = if is_5prime {
            if p < 20 { 19 - p } else { 0 }
        } else if p >= shift {
            (p - shift).min(19)
        } else {
            0
        };
        score *= CFD_MISMATCH_WEIGHTS[r_code][d_code][mapped_pos];
    }

    score.clamp(0.0, 1.0)
}

/// Aggregate CFD Specificity Score (0-100): 100 / (1 + sum(hit_cfd_scores)).
pub fn aggregate_cfd_specificity(hit_scores: &[f64]) -> f64 {
    let sum: f64 = hit_scores.iter().sum();
    ((100.0 / (1.0 + sum)) * 10.0).round() / 10.0
}

// ---------------------------------------------------------------------------
// FASTA & GTF/GFF3 Parsing for Index Construction
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct FastaRecord {
    pub name: String,
    pub sequence: Vec<u8>,
}

pub fn parse_fasta_file(path: &Path) -> Result<Vec<FastaRecord>, String> {
    let file = File::open(path)
        .map_err(|e| format!("Failed to open FASTA '{}': {}", path.display(), e))?;
    parse_fasta_reader(BufReader::new(file))
}

pub fn parse_fasta_reader<R: BufRead>(reader: R) -> Result<Vec<FastaRecord>, String> {
    let mut records = Vec::new();
    let mut current_name: Option<String> = None;
    let mut current_seq: Vec<u8> = Vec::new();

    for line_res in reader.lines() {
        let line = line_res.map_err(|e| format!("Error reading FASTA: {}", e))?;
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with(';') {
            continue;
        }
        if let Some(header) = trimmed.strip_prefix('>') {
            if let Some(name) = current_name.take() {
                records.push(FastaRecord {
                    name,
                    sequence: std::mem::take(&mut current_seq),
                });
            }
            let chrom_name = header
                .split_whitespace()
                .next()
                .unwrap_or("chr1")
                .to_string();
            current_name = Some(chrom_name);
        } else {
            for &b in trimmed.as_bytes() {
                if !b.is_ascii_whitespace() {
                    let up = b.to_ascii_uppercase();
                    current_seq.push(if up == b'U' { b'T' } else { up });
                }
            }
        }
    }

    if let Some(name) = current_name {
        records.push(FastaRecord {
            name,
            sequence: current_seq,
        });
    }

    if records.is_empty() {
        return Err("No FASTA sequence records found".to_string());
    }
    Ok(records)
}

#[derive(Debug, Clone)]
struct AnnotationInterval {
    start: u32,
    end: u32,
    region: RegionClass,
    gene_id: u32,
}

#[derive(Debug, Default)]
struct ChromIntervals {
    intervals: Vec<AnnotationInterval>,
    prefix_max_end: Vec<u32>,
}

#[derive(Debug, Default)]
struct ParsedAnnotations {
    genes: Vec<String>,
    by_chrom: HashMap<String, ChromIntervals>,
}

fn extract_gtf_gene_name(attrs: &str) -> Option<String> {
    // Parse semicolon-delimited GTF (`key "value"`) and GFF3 (`key=value`) attributes by exact key
    // so `Parent=gene-HI_RS00005` never falsely matches attribute key `gene`.
    let mut parsed: HashMap<&str, &str> = HashMap::new();
    for raw_part in attrs.split(';') {
        let part = raw_part.trim();
        if part.is_empty() {
            continue;
        }
        let eq_pos = part.find('=');
        let ws_pos = part.find(char::is_whitespace);
        if let Some(eq) = eq_pos.filter(|&e| ws_pos.map_or(true, |w| e < w)) {
            let k = part[..eq].trim();
            let v = part[eq + 1..].trim().trim_matches('"').trim();
            if !k.is_empty() && !v.is_empty() {
                parsed.entry(k).or_insert(v);
            }
        } else if let Some(ws) = ws_pos {
            let k = part[..ws].trim();
            let rest = part[ws..].trim();
            let v = if let Some(stripped) = rest.strip_prefix('"') {
                stripped.split('"').next().unwrap_or("").trim()
            } else {
                rest.trim_matches('"').trim()
            };
            if !k.is_empty() && !v.is_empty() {
                parsed.entry(k).or_insert(v);
            }
        }
    }
    for key in ["gene_name", "gene", "Name", "gene_id", "ID"] {
        if let Some(&val) = parsed.get(key) {
            return Some(val.to_string());
        }
    }
    None
}

fn parse_gtf_annotations(path: &Path) -> Result<ParsedAnnotations, String> {
    let file = File::open(path)
        .map_err(|e| format!("Failed to open GTF/GFF '{}': {}", path.display(), e))?;
    let reader = BufReader::new(file);

    let mut genes = vec![String::new()]; // index 0 = no gene
    let mut gene_map: HashMap<String, u32> = HashMap::new();
    let mut by_chrom: HashMap<String, ChromIntervals> = HashMap::new();

    for line_res in reader.lines() {
        let line = line_res.map_err(|e| format!("Error reading GTF/GFF: {}", e))?;
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let cols: Vec<&str> = trimmed.split('\t').collect();
        if cols.len() < 8 {
            continue;
        }
        let chrom = cols[0].trim().to_string();
        let feature_type = cols[2].trim().to_ascii_lowercase();
        let start_1: u32 = match cols[3].trim().parse() {
            Ok(v) if v >= 1 => v,
            _ => continue,
        };
        let end_1: u32 = match cols[4].trim().parse() {
            Ok(v) if v >= start_1 => v,
            _ => continue,
        };
        let region = match feature_type.as_str() {
            "cds" => RegionClass::Cds,
            "exon" => RegionClass::Exon,
            "utr" | "five_prime_utr" | "three_prime_utr" | "5utr" | "3utr" => RegionClass::Utr,
            "gene" | "transcript" | "mrna" => RegionClass::Intron,
            _ => continue,
        };

        let gene_id = if cols.len() >= 9 {
            if let Some(gname) = extract_gtf_gene_name(cols[8]) {
                if let Some(&existing) = gene_map.get(&gname) {
                    existing
                } else {
                    let id = genes.len() as u32;
                    genes.push(gname.clone());
                    gene_map.insert(gname, id);
                    id
                }
            } else {
                0
            }
        } else {
            0
        };

        by_chrom
            .entry(chrom)
            .or_default()
            .intervals
            .push(AnnotationInterval {
                start: start_1 - 1, // convert 1-based inclusive to 0-based half-open
                end: end_1,
                region,
                gene_id,
            });
    }

    for ci in by_chrom.values_mut() {
        ci.intervals.sort_by_key(|iv| (iv.start, iv.end));
        ci.prefix_max_end.reserve(ci.intervals.len());
        let mut max_end = 0u32;
        for iv in &ci.intervals {
            if iv.end > max_end {
                max_end = iv.end;
            }
            ci.prefix_max_end.push(max_end);
        }
    }

    Ok(ParsedAnnotations { genes, by_chrom })
}

fn classify_locus_region(
    ci: Option<&ChromIntervals>,
    locus_start: u32,
    locus_end: u32,
) -> (RegionClass, u32) {
    let Some(ci) = ci else {
        return (RegionClass::Intergenic, 0);
    };
    if ci.intervals.is_empty() {
        return (RegionClass::Intergenic, 0);
    }
    let mut best_region = RegionClass::Intergenic;
    let mut best_gene_id = 0u32;

    let idx = ci.intervals.partition_point(|iv| iv.start < locus_end);
    for i in (0..idx).rev() {
        if ci.prefix_max_end[i] <= locus_start {
            break;
        }
        let iv = &ci.intervals[i];
        if iv.end <= locus_start {
            continue;
        }
        if iv.region > best_region || (iv.region == best_region && best_gene_id == 0 && iv.gene_id != 0)
        {
            best_region = iv.region;
            best_gene_id = iv.gene_id;
            if best_region == RegionClass::Cds && best_gene_id != 0 {
                break;
            }
        }
    }
    (best_region, best_gene_id)
}

#[inline]
fn matches_spcas9_pam_bytes(pam: &[u8; 3], include_nag: bool) -> Option<PamClass> {
    if pam[1] == b'G' && pam[2] == b'G' && matches!(pam[0], b'A' | b'C' | b'G' | b'T') {
        Some(PamClass::Canonical)
    } else if include_nag && pam[1] == b'A' && pam[2] == b'G' && matches!(pam[0], b'A' | b'C' | b'G' | b'T')
    {
        Some(PamClass::Nag)
    } else {
        None
    }
}

#[inline]
fn matches_sacas9_pam_bytes(pam: &[u8; 6]) -> Option<PamClass> {
    if matches!(pam[0], b'A' | b'C' | b'G' | b'T')
        && matches!(pam[1], b'A' | b'C' | b'G' | b'T')
        && pam[2] == b'G'
        && matches!(pam[3], b'A' | b'G')
        && matches!(pam[4], b'A' | b'G')
        && pam[5] == b'T'
    {
        Some(PamClass::Canonical)
    } else {
        None
    }
}

#[inline]
fn matches_cas12a_pam_bytes(pam: &[u8; 4]) -> Option<PamClass> {
    if pam[0] == b'T'
        && pam[1] == b'T'
        && pam[2] == b'T'
        && matches!(pam[3], b'A' | b'C' | b'G')
    {
        Some(PamClass::Canonical)
    } else {
        None
    }
}

#[inline]
fn complement_base(b: u8) -> u8 {
    match b {
        b'A' => b'T',
        b'T' => b'A',
        b'C' => b'G',
        b'G' => b'C',
        other => other,
    }
}

fn revcomp_bytes(seq: &[u8], out: &mut [u8]) {
    let n = seq.len();
    for i in 0..n {
        out[i] = complement_base(seq[n - 1 - i]);
    }
}

// ---------------------------------------------------------------------------
// .pvgenome Index Builder & Binary Writer / Reader
// ---------------------------------------------------------------------------

/// Build a PAM-centric 2-bit `.pvgenome` index from multi-chromosome FASTA + optional GTF/GFF3,
/// write it atomically to `output_path`, and return the loaded `GenomeIndex`.
pub fn build_index_from_fasta_gtf(
    fasta_path: &Path,
    gtf_path: Option<&Path>,
    output_path: &Path,
    genome_id: &str,
    enzyme: CasEnzyme,
    include_nag: bool,
) -> Result<GenomeIndex, String> {
    let fasta_records = parse_fasta_file(fasta_path)?;
    let annotations = match gtf_path {
        Some(p) => parse_gtf_annotations(p)?,
        None => ParsedAnnotations {
            genes: vec![String::new()],
            by_chrom: HashMap::new(),
        },
    };

    let spacer_len = enzyme.spacer_len();
    let pam_len = enzyme.pam_len();
    let mut chroms = Vec::with_capacity(fasta_records.len());
    let mut sites: Vec<SiteRecord> = Vec::new();

    let mut rc_spacer_buf = [0u8; 32];
    let mut rc_pam_buf = [0u8; 8];

    for (chr_idx, rec) in fasta_records.iter().enumerate() {
        if chr_idx > u16::MAX as usize {
            return Err("Too many chromosomes (> 65535) for compact chr_id".to_string());
        }
        let chr_id = chr_idx as u16;
        let seq = &rec.sequence;
        let n = seq.len();
        chroms.push(ChromInfo {
            name: rec.name.clone(),
            length: n as u32,
        });

        if n < spacer_len + pam_len {
            continue;
        }

        let intervals = annotations.by_chrom.get(&rec.name);

        for s in 0..=n - (spacer_len + pam_len) {
            match enzyme {
                CasEnzyme::SpCas9 => {
                    // +1 strand: [spacer: s..s+20][PAM: s+20..s+23]
                    let pam_fwd: [u8; 3] = [seq[s + 20], seq[s + 21], seq[s + 22]];
                    if let Some(pam_class) = matches_spcas9_pam_bytes(&pam_fwd, include_nag) {
                        if let Some(spacer_2bit) = encode_spacer_2bit(&seq[s..s + 20]) {
                            if let Some(pam_2bit) = encode_pam_2bit(&pam_fwd) {
                                let (region_class, gene_id) =
                                    classify_locus_region(intervals, s as u32, (s + 20) as u32);
                                sites.push(SiteRecord {
                                    spacer_2bit,
                                    pos: s as u32,
                                    chr_id,
                                    flags: SiteRecord::pack_flags(1, pam_class, region_class),
                                    gene_id,
                                    pam_2bit,
                                });
                            }
                        }
                    }

                    // -1 strand: [RC(PAM): s..s+3][RC(spacer): s+3..s+23]
                    let pam_rev: [u8; 3] = [
                        complement_base(seq[s + 2]),
                        complement_base(seq[s + 1]),
                        complement_base(seq[s]),
                    ];
                    if let Some(pam_class) = matches_spcas9_pam_bytes(&pam_rev, include_nag) {
                        revcomp_bytes(&seq[s + 3..s + 23], &mut rc_spacer_buf[..20]);
                        if let Some(spacer_2bit) = encode_spacer_2bit(&rc_spacer_buf[..20]) {
                            if let Some(pam_2bit) = encode_pam_2bit(&pam_rev) {
                                let (region_class, gene_id) =
                                    classify_locus_region(intervals, (s + 3) as u32, (s + 23) as u32);
                                sites.push(SiteRecord {
                                    spacer_2bit,
                                    pos: (s + 3) as u32,
                                    chr_id,
                                    flags: SiteRecord::pack_flags(-1, pam_class, region_class),
                                    gene_id,
                                    pam_2bit,
                                });
                            }
                        }
                    }
                }
                CasEnzyme::SaCas9 => {
                    // +1 strand: [spacer: s..s+21][PAM: s+21..s+27]
                    let pam_fwd: [u8; 6] = [
                        seq[s + 21],
                        seq[s + 22],
                        seq[s + 23],
                        seq[s + 24],
                        seq[s + 25],
                        seq[s + 26],
                    ];
                    if let Some(pam_class) = matches_sacas9_pam_bytes(&pam_fwd) {
                        if let Some(spacer_2bit) = encode_spacer_2bit(&seq[s..s + 21]) {
                            if let Some(pam_2bit) = encode_pam_2bit(&pam_fwd) {
                                let (region_class, gene_id) =
                                    classify_locus_region(intervals, s as u32, (s + 21) as u32);
                                sites.push(SiteRecord {
                                    spacer_2bit,
                                    pos: s as u32,
                                    chr_id,
                                    flags: SiteRecord::pack_flags(1, pam_class, region_class),
                                    gene_id,
                                    pam_2bit,
                                });
                            }
                        }
                    }

                    // -1 strand: [RC(PAM): s..s+6][RC(spacer): s+6..s+27]
                    revcomp_bytes(&seq[s..s + 6], &mut rc_pam_buf[..6]);
                    let pam_rev: [u8; 6] = [
                        rc_pam_buf[0],
                        rc_pam_buf[1],
                        rc_pam_buf[2],
                        rc_pam_buf[3],
                        rc_pam_buf[4],
                        rc_pam_buf[5],
                    ];
                    if let Some(pam_class) = matches_sacas9_pam_bytes(&pam_rev) {
                        revcomp_bytes(&seq[s + 6..s + 27], &mut rc_spacer_buf[..21]);
                        if let Some(spacer_2bit) = encode_spacer_2bit(&rc_spacer_buf[..21]) {
                            if let Some(pam_2bit) = encode_pam_2bit(&pam_rev) {
                                let (region_class, gene_id) =
                                    classify_locus_region(intervals, (s + 6) as u32, (s + 27) as u32);
                                sites.push(SiteRecord {
                                    spacer_2bit,
                                    pos: (s + 6) as u32,
                                    chr_id,
                                    flags: SiteRecord::pack_flags(-1, pam_class, region_class),
                                    gene_id,
                                    pam_2bit,
                                });
                            }
                        }
                    }
                }
                CasEnzyme::Cas12a => {
                    // +1 strand: [PAM: s..s+4][spacer: s+4..s+27]
                    let pam_fwd: [u8; 4] = [seq[s], seq[s + 1], seq[s + 2], seq[s + 3]];
                    if let Some(pam_class) = matches_cas12a_pam_bytes(&pam_fwd) {
                        if let Some(spacer_2bit) = encode_spacer_2bit(&seq[s + 4..s + 27]) {
                            if let Some(pam_2bit) = encode_pam_2bit(&pam_fwd) {
                                let (region_class, gene_id) =
                                    classify_locus_region(intervals, (s + 4) as u32, (s + 27) as u32);
                                sites.push(SiteRecord {
                                    spacer_2bit,
                                    pos: (s + 4) as u32,
                                    chr_id,
                                    flags: SiteRecord::pack_flags(1, pam_class, region_class),
                                    gene_id,
                                    pam_2bit,
                                });
                            }
                        }
                    }

                    // -1 strand: [RC(spacer): s..s+23][RC(PAM): s+23..s+27]
                    revcomp_bytes(&seq[s + 23..s + 27], &mut rc_pam_buf[..4]);
                    let pam_rev: [u8; 4] = [rc_pam_buf[0], rc_pam_buf[1], rc_pam_buf[2], rc_pam_buf[3]];
                    if let Some(pam_class) = matches_cas12a_pam_bytes(&pam_rev) {
                        revcomp_bytes(&seq[s..s + 23], &mut rc_spacer_buf[..23]);
                        if let Some(spacer_2bit) = encode_spacer_2bit(&rc_spacer_buf[..23]) {
                            if let Some(pam_2bit) = encode_pam_2bit(&pam_rev) {
                                let (region_class, gene_id) =
                                    classify_locus_region(intervals, s as u32, (s + 23) as u32);
                                sites.push(SiteRecord {
                                    spacer_2bit,
                                    pos: s as u32,
                                    chr_id,
                                    flags: SiteRecord::pack_flags(-1, pam_class, region_class),
                                    gene_id,
                                    pam_2bit,
                                });
                            }
                        }
                    }
                }
            }
        }
    }

    // Build 5-partition CSR seed tables
    let seed_offsets = enzyme.seed_offsets();
    let mut seed_offsets_csr: [Vec<u64>; NUM_SEED_PARTITIONS] =
        std::array::from_fn(|_| vec![0u64; SEED_BUCKETS + 1]);
    let mut seed_entries: [Vec<u32>; NUM_SEED_PARTITIONS] =
        std::array::from_fn(|_| vec![0u32; sites.len()]);

    for p in 0..NUM_SEED_PARTITIONS {
        let mut counts = vec![0u64; SEED_BUCKETS];
        let off = seed_offsets[p];
        for site in &sites {
            let b = extract_4mer_bucket(site.spacer_2bit, off);
            counts[b] += 1;
        }
        let mut running = 0u64;
        for b in 0..SEED_BUCKETS {
            seed_offsets_csr[p][b] = running;
            running += counts[b];
        }
        seed_offsets_csr[p][SEED_BUCKETS] = running;

        let mut cursors = seed_offsets_csr[p][..SEED_BUCKETS].to_vec();
        for (site_idx, site) in sites.iter().enumerate() {
            let b = extract_4mer_bucket(site.spacer_2bit, off);
            let dst = cursors[b] as usize;
            seed_entries[p][dst] = site_idx as u32;
            cursors[b] += 1;
        }
    }

    let index = GenomeIndex {
        header: GenomeHeader {
            genome_id: genome_id.to_string(),
            enzyme,
            spacer_len: spacer_len as u8,
            include_nag,
            num_chroms: chroms.len() as u32,
            num_genes: annotations.genes.len() as u32,
            num_sites: sites.len() as u64,
        },
        chroms,
        genes: annotations.genes,
        sites,
        seed_offsets_csr,
        seed_entries,
    };

    index.save(output_path)?;
    Ok(index)
}

impl GenomeIndex {
    pub fn save(&self, path: &Path) -> Result<(), String> {
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent).map_err(|e| {
                    format!("Failed to create output dir '{}': {}", parent.display(), e)
                })?;
            }
        }
        let tmp_path = path.with_extension("pvgenome.tmp");
        {
            let file = File::create(&tmp_path).map_err(|e| {
                format!("Failed to create temp index '{}': {}", tmp_path.display(), e)
            })?;
            let mut w = BufWriter::new(file);
            let gid_bytes = self.header.genome_id.as_bytes();

            // 32-byte header
            w.write_all(PVGENOME_MAGIC).map_err(|e| e.to_string())?;
            w.write_all(&PVGENOME_VERSION.to_le_bytes())
                .map_err(|e| e.to_string())?;
            w.write_all(&[
                self.header.enzyme as u8,
                self.header.spacer_len,
                if self.header.include_nag { 1 } else { 0 },
                0u8,
            ])
            .map_err(|e| e.to_string())?;
            w.write_all(&self.header.num_chroms.to_le_bytes())
                .map_err(|e| e.to_string())?;
            w.write_all(&self.header.num_genes.to_le_bytes())
                .map_err(|e| e.to_string())?;
            w.write_all(&self.header.num_sites.to_le_bytes())
                .map_err(|e| e.to_string())?;
            w.write_all(&(gid_bytes.len() as u32).to_le_bytes())
                .map_err(|e| e.to_string())?;

            w.write_all(gid_bytes).map_err(|e| e.to_string())?;

            for chr in &self.chroms {
                let nb = chr.name.as_bytes();
                w.write_all(&(nb.len() as u16).to_le_bytes())
                    .map_err(|e| e.to_string())?;
                w.write_all(nb).map_err(|e| e.to_string())?;
                w.write_all(&chr.length.to_le_bytes())
                    .map_err(|e| e.to_string())?;
            }

            for gene in &self.genes {
                let gb = gene.as_bytes();
                w.write_all(&(gb.len() as u16).to_le_bytes())
                    .map_err(|e| e.to_string())?;
                w.write_all(gb).map_err(|e| e.to_string())?;
            }

            for site in &self.sites {
                w.write_all(&site.spacer_2bit.to_le_bytes())
                    .map_err(|e| e.to_string())?;
                w.write_all(&site.pos.to_le_bytes())
                    .map_err(|e| e.to_string())?;
                w.write_all(&site.chr_id.to_le_bytes())
                    .map_err(|e| e.to_string())?;
                w.write_all(&[site.flags, 0u8]).map_err(|e| e.to_string())?;
                w.write_all(&site.gene_id.to_le_bytes())
                    .map_err(|e| e.to_string())?;
                w.write_all(&site.pam_2bit.to_le_bytes())
                    .map_err(|e| e.to_string())?;
            }

            for p in 0..NUM_SEED_PARTITIONS {
                for &off in &self.seed_offsets_csr[p] {
                    w.write_all(&off.to_le_bytes()).map_err(|e| e.to_string())?;
                }
                for &entry in &self.seed_entries[p] {
                    w.write_all(&entry.to_le_bytes())
                        .map_err(|e| e.to_string())?;
                }
            }
            w.flush().map_err(|e| e.to_string())?;
        }

        std::fs::rename(&tmp_path, path)
            .map_err(|e| format!("Failed to finalize '{}': {}", path.display(), e))?;
        Ok(())
    }

    pub fn read_header(path: &Path) -> Result<GenomeHeader, String> {
        let file = File::open(path)
            .map_err(|e| format!("Failed to open '{}': {}", path.display(), e))?;
        let mut r = BufReader::new(file);
        read_header_from_reader(&mut r)
    }

    pub fn load(path: &Path) -> Result<Self, String> {
        let file = File::open(path)
            .map_err(|e| format!("Failed to open '{}': {}", path.display(), e))?;
        let mut r = BufReader::new(file);
        let header = read_header_from_reader(&mut r)?;

        let mut chroms = Vec::with_capacity(header.num_chroms as usize);
        for _ in 0..header.num_chroms {
            let name_len = read_u16(&mut r)? as usize;
            let mut nb = vec![0u8; name_len];
            r.read_exact(&mut nb).map_err(|e| e.to_string())?;
            let name = String::from_utf8_lossy(&nb).into_owned();
            let length = read_u32(&mut r)?;
            chroms.push(ChromInfo { name, length });
        }

        let mut genes = Vec::with_capacity(header.num_genes as usize);
        for _ in 0..header.num_genes {
            let g_len = read_u16(&mut r)? as usize;
            let mut gb = vec![0u8; g_len];
            r.read_exact(&mut gb).map_err(|e| e.to_string())?;
            genes.push(String::from_utf8_lossy(&gb).into_owned());
        }

        let n_sites = header.num_sites as usize;
        let mut sites = Vec::with_capacity(n_sites);
        for _ in 0..n_sites {
            let spacer_2bit = read_u64(&mut r)?;
            let pos = read_u32(&mut r)?;
            let chr_id = read_u16(&mut r)?;
            let mut fbuf = [0u8; 2];
            r.read_exact(&mut fbuf).map_err(|e| e.to_string())?;
            let flags = fbuf[0];
            let gene_id = read_u32(&mut r)?;
            let pam_2bit = read_u32(&mut r)?;
            sites.push(SiteRecord {
                spacer_2bit,
                pos,
                chr_id,
                flags,
                gene_id,
                pam_2bit,
            });
        }

        let mut seed_offsets_csr: [Vec<u64>; NUM_SEED_PARTITIONS] =
            std::array::from_fn(|_| Vec::with_capacity(SEED_BUCKETS + 1));
        let mut seed_entries: [Vec<u32>; NUM_SEED_PARTITIONS] =
            std::array::from_fn(|_| Vec::with_capacity(n_sites));

        for p in 0..NUM_SEED_PARTITIONS {
            for _ in 0..(SEED_BUCKETS + 1) {
                seed_offsets_csr[p].push(read_u64(&mut r)?);
            }
            for _ in 0..n_sites {
                seed_entries[p].push(read_u32(&mut r)?);
            }
        }

        Ok(Self {
            header,
            chroms,
            genes,
            sites,
            seed_offsets_csr,
            seed_entries,
        })
    }

    /// Seed-partitioned search for `<= 4` mismatches (+ optional 1-bp bulge mode),
    /// computing MIT & CFD specificity scores and sorting Exonic/CDS hits first.
    pub fn search(&self, guide_spacer: &str, opts: &SearchOptions) -> Result<OffTargetSearchResult, String> {
        let t0 = Instant::now();
        let clean = guide_spacer.trim().to_ascii_uppercase().replace('U', "T");
        let expected_len = self.header.spacer_len as usize;
        if clean.len() != expected_len {
            return Err(format!(
                "Guide spacer length {} does not match {} index spacer length {}",
                clean.len(),
                self.header.enzyme.as_str(),
                expected_len
            ));
        }
        let guide_2bit = encode_spacer_2bit(clean.as_bytes())
            .ok_or_else(|| format!("Spacer '{}' contains non-ACGT bases", clean))?;

        let max_mm = opts.max_mismatches.min(4);
        let seed_offsets = self.header.enzyme.seed_offsets();
        let mut seen = HashSet::<u32>::new();
        let mut candidate_indices = Vec::<u32>::new();

        // Standard <= 4 mismatch pigeonhole lookup across 5 disjoint 4-mer partitions
        for p in 0..NUM_SEED_PARTITIONS {
            let bucket = extract_4mer_bucket(guide_2bit, seed_offsets[p]);
            let start = self.seed_offsets_csr[p][bucket] as usize;
            let end = self.seed_offsets_csr[p][bucket + 1] as usize;
            for &site_idx in &self.seed_entries[p][start..end] {
                if seen.insert(site_idx) {
                    candidate_indices.push(site_idx);
                }
            }
        }

        // In 1-bp bulge mode, also probe shifted 4-mers on partitions 0..4 to catch RNA/DNA bulges
        if opts.allow_bulge {
            for p in 0..NUM_SEED_PARTITIONS {
                let off = seed_offsets[p];
                for shift in [-1isize, 1isize] {
                    let s_off = off as isize + shift;
                    if s_off >= 0 && (s_off as usize) + SEED_KMER_LEN <= expected_len {
                        let shifted_bucket = extract_4mer_bucket(guide_2bit, s_off as usize);
                        let start = self.seed_offsets_csr[p][shifted_bucket] as usize;
                        let end = self.seed_offsets_csr[p][shifted_bucket + 1] as usize;
                        for &site_idx in &self.seed_entries[p][start..end] {
                            if seen.insert(site_idx) {
                                candidate_indices.push(site_idx);
                            }
                        }
                    }
                }
            }
        }

        let pam_len = self.header.enzyme.pam_len();
        let mut all_hits = Vec::<OffTargetHit>::new();
        let mut exact_matches_seen = 0usize;

        for site_idx in candidate_indices {
            let site = &self.sites[site_idx as usize];
            if !opts.include_nag && site.pam_class() == PamClass::Nag {
                continue;
            }

            let chr_name = &self.chroms[site.chr_id as usize].name;
            let strand = site.strand();
            if let Some((ref ex_chr, ex_pos, ex_strand)) = opts.exclude_locus {
                if chr_name == ex_chr && site.pos == ex_pos && strand == ex_strand {
                    continue;
                }
            }

            let mm = mismatch_count_2bit(guide_2bit, site.spacer_2bit, expected_len);
            let is_5prime = self.header.enzyme == CasEnzyme::Cas12a;
            let (final_mm, bulge_type, bulge_pos, mm_positions) = if mm <= max_mm {
                (
                    mm,
                    BulgeType::None,
                    None,
                    mismatch_positions_2bit(guide_2bit, site.spacer_2bit, expected_len),
                )
            } else if opts.allow_bulge {
                // Allow 1-bp bulge with <= 2 additional mismatches
                if let Some((b_mm, b_type, b_pos, b_mm_pos)) = detect_1bp_bulge_2bit_for_enzyme(
                    guide_2bit,
                    site.spacer_2bit,
                    expected_len,
                    max_mm.min(2),
                    is_5prime,
                ) {
                    (b_mm, b_type, Some(b_pos), b_mm_pos)
                } else {
                    continue;
                }
            } else {
                continue;
            };

            // If no explicit exclude_locus was passed, treat the first exact 0-mm canonical match
            // as the intended on-target locus so aggregate MIT/CFD reflects off-target risk accurately.
            if opts.exclude_locus.is_none()
                && final_mm == 0
                && bulge_type == BulgeType::None
                && site.pam_class() == PamClass::Canonical
            {
                exact_matches_seen += 1;
                if exact_matches_seen == 1 {
                    continue;
                }
            }

            let pam_str = decode_pam_2bit(site.pam_2bit, pam_len);
            let spacer_str = decode_spacer_2bit(site.spacer_2bit, expected_len);
            let mit_score = compute_mit_hit_score_for_enzyme(
                &mm_positions,
                expected_len,
                site.pam_class(),
                bulge_type,
                self.header.enzyme,
            );
            let cfd_score = compute_cfd_hit_score_2bit_aligned(
                guide_2bit,
                site.spacer_2bit,
                expected_len,
                &mm_positions,
                &pam_str,
                self.header.enzyme,
                bulge_type,
                bulge_pos,
            );
            let region_class = site.region_class();
            let gene = if site.gene_id > 0 {
                self.genes.get(site.gene_id as usize).cloned()
            } else {
                None
            };

            all_hits.push(OffTargetHit {
                chromosome: chr_name.clone(),
                position: site.pos,
                strand,
                spacer: spacer_str,
                pam: pam_str,
                mismatches: final_mm,
                mismatch_positions: mm_positions,
                bulge_type,
                bulge_position: bulge_pos,
                mit_score,
                cfd_score,
                region_class,
                gene,
            });
        }

        // Aggregate specificity over all off-target hits before truncating to max_hits
        let mit_scores: Vec<f64> = all_hits.iter().map(|h| h.mit_score).collect();
        let cfd_scores: Vec<f64> = all_hits.iter().map(|h| h.cfd_score).collect();
        let mit_specificity = aggregate_mit_specificity(&mit_scores);
        let cfd_specificity = aggregate_cfd_specificity(&cfd_scores);

        let total_off_targets = all_hits.len();
        let mut exonic_off_targets = 0usize;
        let mut intronic_off_targets = 0usize;
        let mut intergenic_off_targets = 0usize;
        for h in &all_hits {
            match h.region_class {
                RegionClass::Cds | RegionClass::Exon | RegionClass::Utr => exonic_off_targets += 1,
                RegionClass::Intron => intronic_off_targets += 1,
                RegionClass::Intergenic => intergenic_off_targets += 1,
            }
        }

        // Sort Exonic/CDS off-target hits first, then by fewest mismatches and highest CFD risk
        all_hits.sort_by(|a, b| {
            let a_exonic = a.region_class.is_exonic_or_cds();
            let b_exonic = b.region_class.is_exonic_or_cds();
            b_exonic
                .cmp(&a_exonic)
                .then_with(|| b.region_class.cmp(&a.region_class))
                .then_with(|| a.mismatches.cmp(&b.mismatches))
                .then_with(|| {
                    b.cfd_score
                        .partial_cmp(&a.cfd_score)
                        .unwrap_or(std::cmp::Ordering::Equal)
                })
                .then_with(|| {
                    b.mit_score
                        .partial_cmp(&a.mit_score)
                        .unwrap_or(std::cmp::Ordering::Equal)
                })
                .then_with(|| a.chromosome.cmp(&b.chromosome))
                .then_with(|| a.position.cmp(&b.position))
        });

        if all_hits.len() > opts.max_hits {
            all_hits.truncate(opts.max_hits);
        }

        let elapsed_ms = (t0.elapsed().as_secs_f64() * 1000.0 * 100.0).round() / 100.0;

        Ok(OffTargetSearchResult {
            guide_spacer: clean,
            enzyme: self.header.enzyme,
            genome_id: self.header.genome_id.clone(),
            mit_specificity,
            cfd_specificity,
            total_off_targets,
            exonic_off_targets,
            intronic_off_targets,
            intergenic_off_targets,
            hits: all_hits,
            elapsed_ms,
        })
    }
}

fn read_header_from_reader<R: Read>(r: &mut R) -> Result<GenomeHeader, String> {
    let mut magic = [0u8; 8];
    r.read_exact(&mut magic)
        .map_err(|e| format!("Failed to read .pvgenome magic: {}", e))?;
    if &magic != PVGENOME_MAGIC {
        return Err("Invalid .pvgenome file header magic".to_string());
    }
    let version = read_u32(r)?;
    if version != PVGENOME_VERSION {
        return Err(format!("Unsupported .pvgenome version {}", version));
    }
    let mut meta = [0u8; 4];
    r.read_exact(&mut meta).map_err(|e| e.to_string())?;
    let enzyme = CasEnzyme::from_u8(meta[0])?;
    let spacer_len = meta[1];
    let include_nag = meta[2] != 0;
    let num_chroms = read_u32(r)?;
    let num_genes = read_u32(r)?;
    let num_sites = read_u64(r)?;
    let gid_len = read_u32(r)? as usize;
    let mut gid_bytes = vec![0u8; gid_len];
    r.read_exact(&mut gid_bytes).map_err(|e| e.to_string())?;
    let genome_id = String::from_utf8_lossy(&gid_bytes).into_owned();

    Ok(GenomeHeader {
        genome_id,
        enzyme,
        spacer_len,
        include_nag,
        num_chroms,
        num_genes,
        num_sites,
    })
}

#[inline]
fn read_u16<R: Read>(r: &mut R) -> Result<u16, String> {
    let mut b = [0u8; 2];
    r.read_exact(&mut b).map_err(|e| e.to_string())?;
    Ok(u16::from_le_bytes(b))
}

#[inline]
fn read_u32<R: Read>(r: &mut R) -> Result<u32, String> {
    let mut b = [0u8; 4];
    r.read_exact(&mut b).map_err(|e| e.to_string())?;
    Ok(u32::from_le_bytes(b))
}

#[inline]
fn read_u64<R: Read>(r: &mut R) -> Result<u64, String> {
    let mut b = [0u8; 8];
    r.read_exact(&mut b).map_err(|e| e.to_string())?;
    Ok(u64::from_le_bytes(b))
}

// ---------------------------------------------------------------------------
// Unit & Integration Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "pstash_crispr_index_{}_{}",
            name,
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn test_2bit_encoding_and_bit_parallel_mismatch() {
        let s1 = b"GAGTCCGAGCAGAAGAAGAA";
        let s2 = b"GAGTCCGAGCAGAAGAAGAA";
        let s3 = b"TAGTCCGAGCAGAAGATGAT"; // 3 mismatches at pos 0, 16, 19
        let p1 = encode_spacer_2bit(s1).unwrap();
        let p2 = encode_spacer_2bit(s2).unwrap();
        let p3 = encode_spacer_2bit(s3).unwrap();

        assert_eq!(decode_spacer_2bit(p1, 20), "GAGTCCGAGCAGAAGAAGAA");
        assert_eq!(mismatch_count_2bit(p1, p2, 20), 0);
        assert_eq!(mismatch_count_2bit(p1, p3, 20), 3);
        assert_eq!(mismatch_positions_2bit(p1, p3, 20), vec![0, 16, 19]);
    }

    #[test]
    fn test_mit_and_cfd_exact_scores() {
        // 0 mismatches canonical NGG => hit MIT = 1.0, hit CFD = 1.0
        assert!((compute_mit_hit_score(&[], 20, PamClass::Canonical, BulgeType::None) - 1.0).abs() < 1e-9);

        // Single mismatch at PAM-distal pos 0 (weight 0.0): t1=1.0, t2=1.0, t3=1.0 => MIT 1.0
        let mit_distal = compute_mit_hit_score(&[0], 20, PamClass::Canonical, BulgeType::None);
        assert!((mit_distal - 1.0).abs() < 1e-9);

        // Single mismatch in seed pos 17 (weight 0.804): MIT = 1 - 0.804 = 0.196
        let mit_seed = compute_mit_hit_score(&[17], 20, PamClass::Canonical, BulgeType::None);
        assert!((mit_seed - 0.196).abs() < 1e-9);

        // CFD wobble rG:dT (guide G, target protospacer A) vs rG:dG (guide G, target protospacer C)
        let guide = encode_spacer_2bit(b"GAGTCCGAGCAGAAGAAGAA").unwrap();
        let wobble_target = encode_spacer_2bit(b"AAGTCCGAGCAGAAGAAGAA").unwrap(); // pos 0 G->A (rG:dT)
        let steric_target = encode_spacer_2bit(b"CAGTCCGAGCAGAAGAAGAA").unwrap(); // pos 0 G->C (rG:dG)
        let cfd_wobble = compute_cfd_hit_score_2bit(
            guide,
            wobble_target,
            20,
            &[0],
            "AGG",
            CasEnzyme::SpCas9,
            BulgeType::None,
        );
        let cfd_steric = compute_cfd_hit_score_2bit(
            guide,
            steric_target,
            20,
            &[0],
            "AGG",
            CasEnzyme::SpCas9,
            BulgeType::None,
        );
        assert!((cfd_wobble - 0.957).abs() < 1e-6);
        assert!((cfd_steric - 0.786).abs() < 1e-6);
        assert!(cfd_wobble > cfd_steric);

        // NAG PAM penalty
        let cfd_nag = compute_cfd_hit_score_2bit(
            guide,
            guide,
            20,
            &[],
            "AAG",
            CasEnzyme::SpCas9,
            BulgeType::None,
        );
        assert!((cfd_nag - 0.259259259).abs() < 1e-6);
    }

    #[test]
    fn test_synthetic_multichrom_fasta_gtf_build_and_query() {
        let dir = temp_dir("synth_e2e");
        let fasta_path = dir.join("genome.fa");
        let gtf_path = dir.join("genes.gtf");
        let idx_path = dir.join("synth.pvgenome");

        // On-target spacer: GAGTCCGAGCAGAAGAAGAA + AGG (chr1)
        // Off-target 1 (1mm, intergenic, distal pos 0 G->A): AAGTCCGAGCAGAAGAAGAA + TGG (chr1)
        // Off-target 2 (2mm, CDS in TP53, pos 0 & 1): ATGTCCGAGCAGAAGAAGAA + CGG (chr2, CDS!)
        // Off-target 3 (3mm, Intron in BRCA1): ACATCCGAGCAGAAGAAGAA + GGG (chr2, Intron!)
        // Off-target 4 (4mm, Exon in MYC): ACAGCCGAGCAGAAGAAGAA + AGG (chr2, Exon!)
        // Off-target 5 (1-bp RNA bulge in chr1: GAGTCCGAGCAGAA_GAAGAA -> AGAGTCCGAGCAGAAGAGAA? Let's test 1-bp RNA bulge:
        //   guide[0..10] = GAGTCCGAGC, guide[11..20] = GAAGAAGAA (missing pos 10 'A')
        //   stored 20nt target = "T" + "GAGTCCGAGC" + "GAAGAAGAA" = "TGAGTCCGAGCGAAGAAGAA" + TGG
        let chr1 = format!(
            "{}GAGTCCGAGCAGAAGAAGAAAGG{}AAGTCCGAGCAGAAGAAGAATGG{}TGAGTCCGAGCGAAGAAGAATGG{}",
            "CCCCCCCCCCCCCCCCCCCC",
            "TTTTTTTTTTTTTTTTTTTT",
            "TTTTTTTTTTTTTTTTTTTT",
            "CCCCCCCCCCCCCCCCCCCC"
        );
        let chr2 = format!(
            "{}ACATCCGAGCAGAAGAAGAAGGG{}ATGTCCGAGCAGAAGAAGAACGG{}ACAGCCGAGCAGAAGAAGAAAGG{}",
            "CCCCCCCCCCCCCCCCCCCC", // 0..20
            "TTTTTTTTTTTTTTTTTTTT", // 43..63
            "TTTTTTTTTTTTTTTTTTTT", // 86..106
            "CCCCCCCCCCCCCCCCCCCC"
        );

        let fasta_content = format!(">chr1 synthetic\n{}\n>chr2 synthetic\n{}\n", chr1, chr2);
        fs::write(&fasta_path, fasta_content).unwrap();

        // chr2 positions (0-indexed):
        //   20..43: Intron hit (ACATCCGAGCAGAAGAAGAA) inside BRCA1 gene span [10..70]
        //   63..86: CDS hit (ATGTCCGAGCAGAAGAAGAA) inside TP53 CDS [60..90]
        //   106..129: Exon hit (ACAGCCGAGCAGAAGAAGAA) inside MYC exon [104..130]
        let gtf_content = [
            "chr2\tRefSeq\tgene\t11\t70\t.\t+\t.\tgene_id \"ENSG0001\"; gene_name \"BRCA1\";",
            "chr2\tRefSeq\tCDS\t61\t90\t.\t+\t0\tgene_id \"ENSG0002\"; gene_name \"TP53\";",
            "chr2\tRefSeq\texon\t105\t130\t.\t+\t.\tgene_id \"ENSG0003\"; gene_name \"MYC\";",
        ]
        .join("\n");
        fs::write(&gtf_path, gtf_content).unwrap();

        let built = build_index_from_fasta_gtf(
            &fasta_path,
            Some(&gtf_path),
            &idx_path,
            "synthetic_test",
            CasEnzyme::SpCas9,
            true,
        )
        .unwrap();
        assert!(built.header.num_sites >= 5);

        // Round-trip load from disk
        let loaded = GenomeIndex::load(&idx_path).unwrap();
        assert_eq!(loaded.header.genome_id, "synthetic_test");
        assert_eq!(loaded.chroms.len(), 2);

        let res = loaded
            .search(
                "GAGTCCGAGCAGAAGAAGAA",
                &SearchOptions {
                    max_mismatches: 4,
                    include_nag: true,
                    allow_bulge: false,
                    max_hits: 50,
                    exclude_locus: None,
                },
            )
            .unwrap();

        // Should find 4 mismatch off-targets (1mm intergenic, 2mm TP53 CDS, 3mm BRCA1 intron, 4mm MYC exon)
        assert_eq!(res.total_off_targets, 4);
        assert_eq!(res.exonic_off_targets, 2); // TP53 CDS + MYC Exon
        assert_eq!(res.intronic_off_targets, 1); // BRCA1 Intron
        assert_eq!(res.intergenic_off_targets, 1); // chr1 intergenic

        // Exonic/CDS hits MUST be sorted before Intronic and Intergenic hits!
        assert_eq!(res.hits[0].region_class, RegionClass::Cds);
        assert_eq!(res.hits[0].gene.as_deref(), Some("TP53"));
        assert_eq!(res.hits[0].mismatches, 2);

        assert_eq!(res.hits[1].region_class, RegionClass::Exon);
        assert_eq!(res.hits[1].gene.as_deref(), Some("MYC"));
        assert_eq!(res.hits[1].mismatches, 4);

        assert_eq!(res.hits[2].region_class, RegionClass::Intron);
        assert_eq!(res.hits[2].gene.as_deref(), Some("BRCA1"));
        assert_eq!(res.hits[2].mismatches, 3);

        assert_eq!(res.hits[3].region_class, RegionClass::Intergenic);
        assert_eq!(res.hits[3].mismatches, 1);

        // Verify MIT and CFD specificity bounds (0 < score < 100)
        assert!(res.mit_specificity > 0.0 && res.mit_specificity < 100.0);
        assert!(res.cfd_specificity > 0.0 && res.cfd_specificity < 100.0);
        assert!(res.elapsed_ms < 50.0);

        // Also test 1-bp bulge mode catches the RNA bulge site on chr1
        let bulge_res = loaded
            .search(
                "GAGTCCGAGCAGAAGAAGAA",
                &SearchOptions {
                    max_mismatches: 4,
                    include_nag: true,
                    allow_bulge: true,
                    max_hits: 50,
                    exclude_locus: None,
                },
            )
            .unwrap();
        assert!(bulge_res.total_off_targets >= 5);
        assert!(bulge_res
            .hits
            .iter()
            .any(|h| h.bulge_type == BulgeType::Rna));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_cas12a_and_sacas9_indexing() {
        let dir = temp_dir("cas12a_sacas9");
        let fasta_path = dir.join("multi.fa");
        let cas12a_idx = dir.join("cas12a.pvgenome");
        let sacas9_idx = dir.join("sacas9.pvgenome");

        // Cas12a: TTTV + 23-nt spacer
        // SaCas9: 21-nt spacer + NNGRRT
        let seq = format!(
            "AAAAAA{}GAGTCCGAGCAGAAGAAGAAGAAAAA{}TTTTTTTTTTTT{}GAGTCCGAGCAGAAGAAGAAACCGAGTTTTT",
            "TTTA", // Cas12a PAM + 23nt
            "TTTT",
            "AAAA",
        );
        // SaCas9 target: 21nt "GAGTCCGAGCAGAAGAAGAAG" + "CCGAGT" (N=C, N=C, G=G, R=A, R=G, T=T)
        fs::write(&fasta_path, format!(">chr1\n{}\n", seq)).unwrap();

        let idx12 = build_index_from_fasta_gtf(
            &fasta_path,
            None,
            &cas12a_idx,
            "test_12a",
            CasEnzyme::Cas12a,
            false,
        )
        .unwrap();
        assert!(idx12.header.num_sites >= 1);
        let q12 = idx12
            .search("GAGTCCGAGCAGAAGAAGAAGAA", &SearchOptions::default())
            .unwrap();
        assert_eq!(q12.mit_specificity, 100.0); // only 1 exact site -> 0 off-targets

        let idx_sa = build_index_from_fasta_gtf(
            &fasta_path,
            None,
            &sacas9_idx,
            "test_sa",
            CasEnzyme::SaCas9,
            false,
        )
        .unwrap();
        assert!(idx_sa.header.num_sites >= 1);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_cas12a_5prime_weights_bulges_cfd_shift_spry_and_gff3() {
        // 1. SpRY & xCas9 must NOT silently downgrade to SpCas9
        assert!(CasEnzyme::from_str_name("SpRY").is_err());
        assert!(CasEnzyme::from_str_name("xCas9").is_err());
        assert_eq!(CasEnzyme::from_str_name("SpCas9").unwrap(), CasEnzyme::SpCas9);

        // 2. GFF3 attribute boundary parsing: Parent=gene-HI_RS00005 must NOT match `gene`
        let attrs = "ID=cds-WP_005646416.1;Parent=gene-HI_RS00005;Name=WP_005646416.1;gbkey=CDS;gene=gap";
        assert_eq!(extract_gtf_gene_name(attrs).as_deref(), Some("gap"));

        // 3. Cas12a 5'-PAM seed mismatch (pos 1) must be heavily penalized vs distal pos 21
        let mit_seed = compute_mit_hit_score_for_enzyme(
            &[1],
            23,
            PamClass::Canonical,
            BulgeType::None,
            CasEnzyme::Cas12a,
        );
        let mit_distal = compute_mit_hit_score_for_enzyme(
            &[21],
            23,
            PamClass::Canonical,
            BulgeType::None,
            CasEnzyme::Cas12a,
        );
        assert!(mit_seed < 0.35, "Cas12a seed mismatch MIT should be ~0.315, got {}", mit_seed);
        assert!(mit_distal > 0.95, "Cas12a distal mismatch MIT should be 1.0, got {}", mit_distal);

        // 4. Cas12a 5'-anchored 1-bp DNA & RNA bulge detection
        let guide_str = b"CTTGTCATTATAGGAAGTGATTG"; // 23 nt
        let g2 = encode_spacer_2bit(guide_str).unwrap();
        // DNA bulge at pos 10 (extra 'A' inserted in target at pos 10; 5' 0..10 preserved, 3' shifted right)
        let dna_bulge_target = b"CTTGTCATTAATAGGAAGTGATT"; // 23 nt
        let t_dna = encode_spacer_2bit(dna_bulge_target).unwrap();
        let det_dna = detect_1bp_bulge_2bit_for_enzyme(g2, t_dna, 23, 2, true);
        assert!(matches!(det_dna, Some((0, BulgeType::Dna, _, _))));

        // RNA bulge at pos 10 (guide[10]='T' bulged out; target skips pos 10 and adds trailing 'C')
        let rna_bulge_target = b"CTTGTCATTAAGGAAGTGATTGC"; // 23 nt
        let t_rna = encode_spacer_2bit(rna_bulge_target).unwrap();
        let det_rna = detect_1bp_bulge_2bit_for_enzyme(g2, t_rna, 23, 2, true);
        assert!(matches!(det_rna, Some((0, BulgeType::Rna, _, _))));

        // 5. 3'-PAM SpCas9 DNA bulge + pre-bulge mismatch CFD reads shifted target coordinate
        let sp_guide = b"GAGTCCGAGCAGAAGAAGAA"; // 20 nt
        let sg = encode_spacer_2bit(sp_guide).unwrap();
        // DNA bulge at pos 10 (extra 'G' in target at pos 10) + pre-bulge mismatch at guide pos 4 ('C' -> 'G' in target[3])
        // Guide[1..11] = "AGTCCGAGCA", put mismatch at i=3 (guide pos 4='C', target[3]='G')
        let sp_target = b"AGTCGAGCAAGAGAAGAAGAA"; // 21 -> first 20: target[0..10]="AGTCGAGCAA", target[10]='G' bulge, target[11..20]="AGAAGAAGAA" wait len=20:
        // Build exact 20nt target: guide[1..11] with pos3 mutated ('C'->'G') = "AGTGCGAGCA", bulge='T' at 10, guide[11..20]="GAAGAAGAA"
        let sp_target_20 = b"AGTGCGAGCATGAAGAAGAA";
        let _ = sp_target;
        let st = encode_spacer_2bit(sp_target_20).unwrap();
        let det = detect_1bp_bulge_2bit_for_enzyme(sg, st, 20, 2, false).unwrap();
        assert_eq!(det.1, BulgeType::Dna);
        assert_eq!(det.0, 1);
        let cfd_shifted = compute_cfd_hit_score_2bit_aligned(
            sg,
            st,
            20,
            &det.3,
            "AGG",
            CasEnzyme::SpCas9,
            det.1,
            Some(det.2),
        );
        assert!(
            cfd_shifted < 0.24,
            "Pre-bulge mismatch must reduce CFD below 0.25 bulge-only score, got {}",
            cfd_shifted
        );
    }
}
