//! Pure-Rust whole-genome CRISPR `.pvgenome` indexer & off-target search engine.
//!
//! Uses `CrisprGenomesDir` (derived from `app.path().app_data_dir()` -> `pstash/genomes`)
//! instead of desktop home-directory lookups, and validates FASTA/GTF input paths against
//! `MobileVaultScope`.

use crate::vault::MobileVaultScope;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use tauri::State;

static PVGENOME_TMP_SEQ: AtomicU64 = AtomicU64::new(1);

const PVGENOME_MAGIC: &[u8; 8] = b"PVGENOM1";
const PVGENOME_VERSION: u32 = 1;
const NUM_SEED_PARTITIONS: usize = 5;
const SEED_KMER_LEN: usize = 4;
const SEED_BUCKETS: usize = 256;
const MAX_GID_LEN: usize = 256;
const MAX_NUM_CHROMS: u32 = 100_000;
const MAX_NUM_GENES: u32 = 1_000_000;
const MAX_NUM_SITES: u64 = 500_000_000;
const MAX_NAME_LEN: usize = 1024;
const MAX_PREALLOC_CAPACITY: usize = 1_048_576;

/// Managed storage directory for compiled `.pvgenome` indices (`<app_data_dir>/pstash/genomes`).
#[derive(Clone)]
pub struct CrisprGenomesDir {
    dir: Arc<Mutex<PathBuf>>,
}

impl CrisprGenomesDir {
    pub fn new(dir: PathBuf) -> Self {
        Self {
            dir: Arc::new(Mutex::new(dir)),
        }
    }

    pub fn get(&self) -> PathBuf {
        self.dir
            .lock()
            .map(|g| g.clone())
            .unwrap_or_else(|_| std::env::temp_dir().join("pstash").join("genomes"))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GenomeIndexInfo {
    pub id: String,
    pub file_name: String,
    pub path: String,
    pub enzyme: String,
    pub spacer_length: u8,
    pub include_nag: bool,
    pub num_chroms: u32,
    pub num_genes: u32,
    pub num_sites: u64,
    pub file_size_bytes: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchOffTargetsRequest {
    pub genome_id: String,
    pub spacers: Vec<String>,
    pub cas_enzyme: Option<String>,
    pub max_mismatches: Option<u8>,
    pub include_nag: Option<bool>,
    pub allow_bulge: Option<bool>,
    pub max_hits: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OffTargetHitDto {
    pub chromosome: String,
    pub position: u32,
    pub strand: i8,
    pub spacer: String,
    pub pam: String,
    pub mismatches: u8,
    pub mismatch_positions: Vec<u8>,
    pub bulge_type: String,
    pub bulge_position: Option<u8>,
    pub mit_score: f64,
    pub cfd_score: f64,
    pub region_class: String,
    pub gene: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OffTargetSearchReport {
    pub spacer: String,
    pub cas_enzyme: String,
    pub genome_id: String,
    pub source: String,
    pub mit_specificity: f64,
    pub cfd_specificity: f64,
    pub total_off_targets: usize,
    pub exonic_off_targets: usize,
    pub intronic_off_targets: usize,
    pub intergenic_off_targets: usize,
    pub hits: Vec<OffTargetHitDto>,
    pub elapsed_ms: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
enum CasEnzyme {
    SpCas9 = 0,
    SaCas9 = 1,
    Cas12a = 2,
}

impl CasEnzyme {
    fn from_str_name(s: &str) -> Result<Self, String> {
        match s.trim().to_ascii_lowercase().as_str() {
            "spcas9" | "cas9" | "spry" | "xcas9" => Ok(CasEnzyme::SpCas9),
            "sacas9" => Ok(CasEnzyme::SaCas9),
            "cas12a" | "cpf1" => Ok(CasEnzyme::Cas12a),
            other => Err(format!("Unsupported Cas enzyme '{}'", other)),
        }
    }

    fn from_u8(v: u8) -> Result<Self, String> {
        match v {
            0 => Ok(CasEnzyme::SpCas9),
            1 => Ok(CasEnzyme::SaCas9),
            2 => Ok(CasEnzyme::Cas12a),
            _ => Err(format!("Unknown Cas enzyme id {}", v)),
        }
    }

    fn as_str(&self) -> &'static str {
        match self {
            CasEnzyme::SpCas9 => "SpCas9",
            CasEnzyme::SaCas9 => "SaCas9",
            CasEnzyme::Cas12a => "Cas12a",
        }
    }

    fn file_slug(&self) -> &'static str {
        match self {
            CasEnzyme::SpCas9 => "spcas9",
            CasEnzyme::SaCas9 => "sacas9",
            CasEnzyme::Cas12a => "cas12a",
        }
    }

    fn spacer_len(&self) -> usize {
        match self {
            CasEnzyme::SpCas9 => 20,
            CasEnzyme::SaCas9 => 21,
            CasEnzyme::Cas12a => 23,
        }
    }

    fn pam_len(&self) -> usize {
        match self {
            CasEnzyme::SpCas9 => 3,
            CasEnzyme::SaCas9 => 6,
            CasEnzyme::Cas12a => 4,
        }
    }

    fn seed_offsets(&self) -> [usize; NUM_SEED_PARTITIONS] {
        match self {
            CasEnzyme::SpCas9 => [0, 4, 8, 12, 16],
            CasEnzyme::SaCas9 => [1, 5, 9, 13, 17],
            CasEnzyme::Cas12a => [0, 4, 8, 12, 16],
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
#[repr(u8)]
enum RegionClass {
    Intergenic = 0,
    Intron = 1,
    Utr = 2,
    Exon = 3,
    Cds = 4,
}

impl RegionClass {
    fn from_u8(v: u8) -> Self {
        match v {
            4 => RegionClass::Cds,
            3 => RegionClass::Exon,
            2 => RegionClass::Utr,
            1 => RegionClass::Intron,
            _ => RegionClass::Intergenic,
        }
    }

    fn as_str(&self) -> &'static str {
        match self {
            RegionClass::Cds => "CDS",
            RegionClass::Exon => "EXONIC",
            RegionClass::Utr => "UTR",
            RegionClass::Intron => "INTRONIC",
            RegionClass::Intergenic => "INTERGENIC",
        }
    }

    fn is_exonic_or_cds(&self) -> bool {
        matches!(self, RegionClass::Cds | RegionClass::Exon)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
enum PamClass {
    Canonical = 0,
    Nag = 1,
    Other = 2,
}

impl PamClass {
    fn from_u8(v: u8) -> Self {
        match v {
            0 => PamClass::Canonical,
            1 => PamClass::Nag,
            _ => PamClass::Other,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BulgeType {
    None,
    Dna,
    Rna,
}

impl BulgeType {
    fn as_str(&self) -> &'static str {
        match self {
            BulgeType::None => "none",
            BulgeType::Dna => "dna",
            BulgeType::Rna => "rna",
        }
    }
}

#[derive(Debug, Clone)]
struct ChromInfo {
    name: String,
    length: u32,
}

#[derive(Debug, Clone, Copy)]
struct SiteRecord {
    spacer_2bit: u64,
    pos: u32,
    chr_id: u16,
    flags: u8,
    gene_id: u32,
    pam_2bit: u32,
}

impl SiteRecord {
    #[inline]
    fn strand(&self) -> i8 {
        if (self.flags & 0x01) == 0 {
            1
        } else {
            -1
        }
    }

    #[inline]
    fn pam_class(&self) -> PamClass {
        PamClass::from_u8((self.flags >> 1) & 0x07)
    }

    #[inline]
    fn region_class(&self) -> RegionClass {
        RegionClass::from_u8((self.flags >> 4) & 0x07)
    }

    #[inline]
    fn pack_flags(strand: i8, pam_class: PamClass, region_class: RegionClass) -> u8 {
        let s_bit: u8 = if strand < 0 { 1 } else { 0 };
        let p_bits: u8 = ((pam_class as u8) & 0x07) << 1;
        let r_bits: u8 = ((region_class as u8) & 0x07) << 4;
        s_bit | p_bits | r_bits
    }
}

struct GenomeHeader {
    genome_id: String,
    enzyme: CasEnzyme,
    spacer_len: u8,
    include_nag: bool,
    num_chroms: u32,
    num_genes: u32,
    num_sites: u64,
}

struct GenomeIndex {
    header: GenomeHeader,
    chroms: Vec<ChromInfo>,
    genes: Vec<String>,
    sites: Vec<SiteRecord>,
    seed_offsets_csr: [Vec<u64>; NUM_SEED_PARTITIONS],
    seed_entries: [Vec<u32>; NUM_SEED_PARTITIONS],
}

const MIT_WEIGHTS: [f64; 20] = [
    0.0, 0.0, 0.014, 0.0, 0.0, 0.395, 0.317, 0.0, 0.389, 0.079, 0.445, 0.508, 0.613, 0.851,
    0.732, 0.828, 0.615, 0.804, 0.685, 0.583,
];

/// Parametric positional/mismatch-class CFD penalty approximation inspired by
/// Doench et al. (2016) Rule Set 2 (indexed `[rRNA_2bit][dDNA_2bit][pos_0..19]`),
/// rather than verbatim empirical Supplementary Table 19 frequencies.
#[rustfmt::skip]
const CFD_MISMATCH_WEIGHTS: [[[f64; 20]; 4]; 4] = [
    [
        [0.857, 0.714, 0.786, 0.786, 0.714, 0.643, 0.571, 0.714, 0.714, 0.500, 0.571, 0.429, 0.357, 0.429, 0.286, 0.214, 0.214, 0.143, 0.143, 0.286],
        [0.857, 0.857, 0.786, 0.714, 0.786, 0.643, 0.714, 0.643, 0.571, 0.643, 0.500, 0.500, 0.429, 0.357, 0.214, 0.286, 0.214, 0.143, 0.214, 0.357],
        [0.929, 0.857, 0.857, 0.786, 0.857, 0.786, 0.714, 0.786, 0.714, 0.643, 0.643, 0.571, 0.500, 0.429, 0.357, 0.357, 0.286, 0.214, 0.286, 0.429],
        [1.0; 20],
    ],
    [
        [0.786, 0.786, 0.714, 0.643, 0.714, 0.571, 0.643, 0.571, 0.500, 0.429, 0.500, 0.357, 0.357, 0.286, 0.214, 0.143, 0.143, 0.071, 0.143, 0.214],
        [0.714, 0.643, 0.643, 0.571, 0.571, 0.500, 0.500, 0.429, 0.429, 0.357, 0.286, 0.286, 0.214, 0.143, 0.143, 0.071, 0.071, 0.043, 0.071, 0.143],
        [1.0; 20],
        [0.857, 0.786, 0.786, 0.714, 0.643, 0.643, 0.571, 0.571, 0.500, 0.429, 0.429, 0.357, 0.286, 0.286, 0.214, 0.143, 0.143, 0.107, 0.143, 0.214],
    ],
    [
        [0.857, 0.786, 0.714, 0.714, 0.643, 0.643, 0.571, 0.571, 0.500, 0.500, 0.429, 0.357, 0.357, 0.286, 0.214, 0.143, 0.143, 0.107, 0.143, 0.286],
        [1.0; 20],
        [0.786, 0.714, 0.714, 0.643, 0.571, 0.571, 0.500, 0.429, 0.429, 0.357, 0.357, 0.286, 0.214, 0.214, 0.143, 0.143, 0.071, 0.071, 0.107, 0.214],
        [0.957, 0.929, 0.929, 0.893, 0.893, 0.857, 0.857, 0.821, 0.821, 0.786, 0.750, 0.714, 0.679, 0.643, 0.571, 0.536, 0.464, 0.429, 0.500, 0.643],
    ],
    [
        [1.0; 20],
        [0.857, 0.786, 0.714, 0.714, 0.643, 0.571, 0.571, 0.500, 0.500, 0.429, 0.357, 0.357, 0.286, 0.214, 0.214, 0.143, 0.143, 0.071, 0.143, 0.214],
        [0.929, 0.857, 0.857, 0.821, 0.786, 0.786, 0.750, 0.714, 0.679, 0.643, 0.607, 0.571, 0.500, 0.464, 0.429, 0.357, 0.321, 0.286, 0.357, 0.464],
        [0.786, 0.714, 0.714, 0.643, 0.571, 0.571, 0.500, 0.500, 0.429, 0.357, 0.357, 0.286, 0.214, 0.214, 0.143, 0.143, 0.071, 0.071, 0.107, 0.179],
    ],
];

fn sanitize_genome_id(raw: &str) -> Result<String, String> {
    let clean: String = raw
        .trim()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
        .collect();
    if clean.is_empty() || clean == "." || clean == ".." || clean.contains("..") {
        return Err(format!("Invalid genome identifier '{}'", raw));
    }
    Ok(clean)
}

#[inline]
fn base_to_2bit(b: u8) -> Option<u8> {
    match b.to_ascii_uppercase() {
        b'A' => Some(0),
        b'C' => Some(1),
        b'G' => Some(2),
        b'T' | b'U' => Some(3),
        _ => None,
    }
}

#[inline]
fn twobit_to_char(code: u8) -> char {
    match code & 0x03 {
        0 => 'A',
        1 => 'C',
        2 => 'G',
        _ => 'T',
    }
}

#[inline]
fn complement_2bit(code: u8) -> u8 {
    code ^ 0x03
}

#[inline]
fn encode_spacer_2bit(seq: &[u8]) -> Option<u64> {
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

fn decode_spacer_2bit(packed: u64, len: usize) -> String {
    let mut s = String::with_capacity(len);
    for i in 0..len {
        s.push(twobit_to_char(((packed >> (2 * i)) & 0x03) as u8));
    }
    s
}

#[inline]
fn encode_pam_2bit(seq: &[u8]) -> Option<u32> {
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

fn decode_pam_2bit(packed: u32, len: usize) -> String {
    let mut s = String::with_capacity(len);
    for i in 0..len {
        s.push(twobit_to_char(((packed >> (2 * i)) & 0x03) as u8));
    }
    s
}

#[inline]
fn mismatch_count_2bit(a: u64, b: u64, len: usize) -> u8 {
    let mask = if len >= 32 {
        0x5555_5555_5555_5555u64
    } else {
        ((1u64 << (2 * len)) - 1) & 0x5555_5555_5555_5555u64
    };
    let diff = a ^ b;
    let mm_bits = (diff | (diff >> 1)) & mask;
    mm_bits.count_ones() as u8
}

#[inline]
fn mismatch_positions_2bit(a: u64, b: u64, len: usize) -> Vec<u8> {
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

fn detect_1bp_bulge_2bit(
    guide: u64,
    target: u64,
    len: usize,
    max_mm_with_bulge: u8,
) -> Option<(u8, BulgeType, u8, Vec<u8>)> {
    let mut best: Option<(u8, BulgeType, u8, Vec<u8>)> = None;

    for b in 1..(len.saturating_sub(1)) {
        let mut mm = 0u8;
        let mut mm_pos = Vec::new();
        for i in 0..b {
            if ((guide >> (2 * i)) & 0x03) != ((target >> (2 * (i + 1))) & 0x03) {
                mm += 1;
                if mm > max_mm_with_bulge {
                    break;
                }
                mm_pos.push(i as u8);
            }
        }
        if mm <= max_mm_with_bulge {
            for i in (b + 1)..len {
                if ((guide >> (2 * i)) & 0x03) != ((target >> (2 * i)) & 0x03) {
                    mm += 1;
                    if mm > max_mm_with_bulge {
                        break;
                    }
                    mm_pos.push(i as u8);
                }
            }
        }
        if mm <= max_mm_with_bulge && best.as_ref().map_or(true, |prev| mm < prev.0) {
            best = Some((mm, BulgeType::Rna, b as u8, mm_pos));
        }
    }

    for b in 1..(len.saturating_sub(1)) {
        let mut mm = 0u8;
        let mut mm_pos = Vec::new();
        for i in 0..b {
            if ((guide >> (2 * (i + 1))) & 0x03) != ((target >> (2 * i)) & 0x03) {
                mm += 1;
                if mm > max_mm_with_bulge {
                    break;
                }
                mm_pos.push((i + 1) as u8);
            }
        }
        if mm <= max_mm_with_bulge {
            for i in (b + 1)..len {
                if ((guide >> (2 * i)) & 0x03) != ((target >> (2 * i)) & 0x03) {
                    mm += 1;
                    if mm > max_mm_with_bulge {
                        break;
                    }
                    mm_pos.push(i as u8);
                }
            }
        }
        if mm <= max_mm_with_bulge && best.as_ref().map_or(true, |prev| mm < prev.0) {
            best = Some((mm, BulgeType::Dna, b as u8, mm_pos));
        }
    }

    best
}

fn compute_mit_hit_score(
    mismatch_positions: &[u8],
    spacer_len: usize,
    pam_class: PamClass,
    bulge_type: BulgeType,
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

    let shift = spacer_len.saturating_sub(20);
    let mut t1 = 1.0f64;
    let mut min_p = 19usize;
    let mut max_p = 0usize;
    for &pos in mismatch_positions {
        let p = pos as usize;
        let mapped = if p >= shift { (p - shift).min(19) } else { 0 };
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

fn cfd_pam_score(pam: &str, enzyme: CasEnzyme) -> f64 {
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

fn compute_cfd_hit_score_2bit(
    guide_2bit: u64,
    target_2bit: u64,
    spacer_len: usize,
    mismatch_positions: &[u8],
    pam_str: &str,
    enzyme: CasEnzyme,
    bulge_type: BulgeType,
) -> f64 {
    let mut score = cfd_pam_score(pam_str, enzyme);
    if score == 0.0 {
        return 0.0;
    }
    if bulge_type != BulgeType::None {
        score *= 0.25;
    }
    let shift = spacer_len.saturating_sub(20);
    for &pos in mismatch_positions {
        let p = pos as usize;
        let r_code = ((guide_2bit >> (2 * p)) & 0x03) as usize;
        let t_code = ((target_2bit >> (2 * p)) & 0x03) as u8;
        let d_code = complement_2bit(t_code) as usize;
        let mapped_pos = if p >= shift { (p - shift).min(19) } else { 0 };
        score *= CFD_MISMATCH_WEIGHTS[r_code][d_code][mapped_pos];
    }
    score.clamp(0.0, 1.0)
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

fn read_header_from_reader<R: Read>(r: &mut R) -> Result<GenomeHeader, String> {
    let mut magic = [0u8; 8];
    r.read_exact(&mut magic)
        .map_err(|e| format!("Failed to read .pvgenome header: {}", e))?;
    if &magic != PVGENOME_MAGIC {
        return Err("Invalid .pvgenome magic header".to_string());
    }
    let version = read_u32(r)?;
    if version != PVGENOME_VERSION {
        return Err(format!("Unsupported .pvgenome version {}", version));
    }
    let mut meta = [0u8; 4];
    r.read_exact(&mut meta).map_err(|e| e.to_string())?;
    let enzyme = CasEnzyme::from_u8(meta[0])?;
    let spacer_len = meta[1];
    if spacer_len == 0 || spacer_len > 32 {
        return Err(format!("Invalid .pvgenome spacer length {}", spacer_len));
    }
    let include_nag = meta[2] != 0;
    let num_chroms = read_u32(r)?;
    if num_chroms > MAX_NUM_CHROMS {
        return Err(format!(
            "Invalid .pvgenome num_chroms {} exceeds maximum {}",
            num_chroms, MAX_NUM_CHROMS
        ));
    }
    let num_genes = read_u32(r)?;
    if num_genes > MAX_NUM_GENES {
        return Err(format!(
            "Invalid .pvgenome num_genes {} exceeds maximum {}",
            num_genes, MAX_NUM_GENES
        ));
    }
    let num_sites = read_u64(r)?;
    if num_sites > MAX_NUM_SITES {
        return Err(format!(
            "Invalid .pvgenome num_sites {} exceeds maximum {}",
            num_sites, MAX_NUM_SITES
        ));
    }
    let gid_len = read_u32(r)? as usize;
    if gid_len > MAX_GID_LEN {
        return Err(format!(
            "Invalid .pvgenome genome_id length {} exceeds maximum {}",
            gid_len, MAX_GID_LEN
        ));
    }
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

fn load_pvgenome(path: &Path) -> Result<GenomeIndex, String> {
    let file =
        File::open(path).map_err(|e| format!("Failed to open '{}': {}", path.display(), e))?;
    let mut r = BufReader::new(file);
    let header = read_header_from_reader(&mut r)?;

    let mut chroms = Vec::with_capacity((header.num_chroms as usize).min(MAX_PREALLOC_CAPACITY));
    for _ in 0..header.num_chroms {
        let name_len = read_u16(&mut r)? as usize;
        if name_len > MAX_NAME_LEN {
            return Err(format!(
                "Invalid .pvgenome chromosome name length {} exceeds maximum {}",
                name_len, MAX_NAME_LEN
            ));
        }
        let mut nb = vec![0u8; name_len];
        r.read_exact(&mut nb).map_err(|e| e.to_string())?;
        let name = String::from_utf8_lossy(&nb).into_owned();
        let length = read_u32(&mut r)?;
        chroms.push(ChromInfo { name, length });
    }

    let mut genes = Vec::with_capacity((header.num_genes as usize).min(MAX_PREALLOC_CAPACITY));
    for _ in 0..header.num_genes {
        let g_len = read_u16(&mut r)? as usize;
        if g_len > MAX_NAME_LEN {
            return Err(format!(
                "Invalid .pvgenome gene name length {} exceeds maximum {}",
                g_len, MAX_NAME_LEN
            ));
        }
        let mut gb = vec![0u8; g_len];
        r.read_exact(&mut gb).map_err(|e| e.to_string())?;
        genes.push(String::from_utf8_lossy(&gb).into_owned());
    }

    let n_sites = usize::try_from(header.num_sites)
        .map_err(|_| "Genome index site count exceeds platform address space".to_string())?;
    let mut sites = Vec::with_capacity(n_sites.min(MAX_PREALLOC_CAPACITY));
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
        std::array::from_fn(|_| Vec::with_capacity(n_sites.min(MAX_PREALLOC_CAPACITY)));

    for p in 0..NUM_SEED_PARTITIONS {
        for _ in 0..(SEED_BUCKETS + 1) {
            seed_offsets_csr[p].push(read_u64(&mut r)?);
        }
        for _ in 0..n_sites {
            seed_entries[p].push(read_u32(&mut r)?);
        }
    }

    Ok(GenomeIndex {
        header,
        chroms,
        genes,
        sites,
        seed_offsets_csr,
        seed_entries,
    })
}

struct FastaRecord {
    name: String,
    sequence: Vec<u8>,
}

fn parse_fasta_file(path: &Path) -> Result<Vec<FastaRecord>, String> {
    let file =
        File::open(path).map_err(|e| format!("Failed to open FASTA '{}': {}", path.display(), e))?;
    let reader = BufReader::new(file);
    let mut records = Vec::new();
    let mut current_name: Option<String> = None;
    let mut current_seq: Vec<u8> = Vec::new();

    for line_res in reader.lines() {
        let line = line_res.map_err(|e| format!("Failed reading FASTA: {}", e))?;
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
            let chrom = header.split_whitespace().next().unwrap_or("chr1").to_string();
            current_name = Some(chrom);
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

fn parse_attribute_pair(raw_attr: &str) -> Option<(&str, &str)> {
    let trimmed = raw_attr.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some((k, v)) = trimmed.split_once('=') {
        let key = k.trim();
        let val = v.trim().trim_matches('"').trim();
        if !key.is_empty() && !val.is_empty() {
            return Some((key, val));
        }
        return None;
    }
    if let Some((k, v)) = trimmed.split_once(|c: char| c.is_whitespace()) {
        let key = k.trim();
        let val_trimmed = v.trim();
        let val = if let Some(inner) = val_trimmed.strip_prefix('"') {
            inner.split('"').next().unwrap_or("").trim()
        } else {
            val_trimmed.split_whitespace().next().unwrap_or("").trim()
        };
        if !key.is_empty() && !val.is_empty() {
            return Some((key, val));
        }
    }
    None
}

fn extract_gtf_gene_name(attrs: &str) -> Option<String> {
    for key in ["gene_name", "gene", "Name", "gene_id", "ID"] {
        for segment in attrs.split(';') {
            if let Some((attr_key, attr_val)) = parse_attribute_pair(segment) {
                if attr_key == key {
                    return Some(attr_val.to_string());
                }
            }
        }
    }
    None
}

fn parse_gtf_annotations(path: &Path) -> Result<ParsedAnnotations, String> {
    let file =
        File::open(path).map_err(|e| format!("Failed to open GTF '{}': {}", path.display(), e))?;
    let reader = BufReader::new(file);
    let mut genes = vec![String::new()];
    let mut gene_map: HashMap<String, u32> = HashMap::new();
    let mut by_chrom: HashMap<String, ChromIntervals> = HashMap::new();

    for line_res in reader.lines() {
        let line = line_res.map_err(|e| format!("Failed reading GTF: {}", e))?;
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let cols: Vec<&str> = trimmed.split('\t').collect();
        if cols.len() < 8 {
            continue;
        }
        let chrom = cols[0].trim().to_string();
        let feat = cols[2].trim().to_ascii_lowercase();
        let start_1: u32 = match cols[3].trim().parse() {
            Ok(v) if v >= 1 => v,
            _ => continue,
        };
        let end_1: u32 = match cols[4].trim().parse() {
            Ok(v) if v >= start_1 => v,
            _ => continue,
        };
        let region = match feat.as_str() {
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
                    if genes.len() >= MAX_NUM_GENES as usize {
                        return Err(format!(
                            "GTF/GFF gene count exceeds maximum ({})",
                            MAX_NUM_GENES
                        ));
                    }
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
                start: start_1 - 1,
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
        if iv.region > best_region
            || (iv.region == best_region && best_gene_id == 0 && iv.gene_id != 0)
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

#[inline]
fn matches_spcas9_pam_bytes(pam: &[u8; 3], include_nag: bool) -> Option<PamClass> {
    if pam[1] == b'G' && pam[2] == b'G' && matches!(pam[0], b'A' | b'C' | b'G' | b'T') {
        Some(PamClass::Canonical)
    } else if include_nag
        && pam[1] == b'A'
        && pam[2] == b'G'
        && matches!(pam[0], b'A' | b'C' | b'G' | b'T')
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

fn build_and_save_pvgenome(
    fasta_path: &Path,
    gtf_path: Option<&Path>,
    output_path: &Path,
    genome_id: &str,
    enzyme: CasEnzyme,
    include_nag: bool,
) -> Result<GenomeIndexInfo, String> {
    let fasta_records = parse_fasta_file(fasta_path)?;
    let annotations = match gtf_path {
        Some(p) => parse_gtf_annotations(p)?,
        None => ParsedAnnotations {
            genes: vec![String::new()],
            by_chrom: HashMap::new(),
        },
    };

    let gid_bytes = genome_id.as_bytes();
    if gid_bytes.len() > MAX_GID_LEN {
        return Err(format!(
            "Genome identifier length {} exceeds maximum {}",
            gid_bytes.len(),
            MAX_GID_LEN
        ));
    }
    if fasta_records.len() > MAX_NUM_CHROMS as usize {
        return Err(format!(
            "Chromosome count {} exceeds maximum {}",
            fasta_records.len(),
            MAX_NUM_CHROMS
        ));
    }
    if annotations.genes.len() > MAX_NUM_GENES as usize {
        return Err(format!(
            "Gene count {} exceeds maximum {}",
            annotations.genes.len(),
            MAX_NUM_GENES
        ));
    }

    let spacer_len = enzyme.spacer_len();
    let pam_len = enzyme.pam_len();
    let mut chroms = Vec::with_capacity(fasta_records.len());
    let mut sites: Vec<SiteRecord> = Vec::new();
    let mut rc_spacer_buf = [0u8; 32];
    let mut rc_pam_buf = [0u8; 8];

    for (chr_idx, rec) in fasta_records.iter().enumerate() {
        if chr_idx > u16::MAX as usize {
            return Err("Too many chromosomes (>65535)".to_string());
        }
        if rec.name.len() > MAX_NAME_LEN {
            return Err(format!(
                "Chromosome name '{}' length {} exceeds maximum {}",
                rec.name,
                rec.name.len(),
                MAX_NAME_LEN
            ));
        }
        if rec.sequence.len() > u32::MAX as usize {
            return Err(format!(
                "Chromosome '{}' length {} exceeds u32 maximum",
                rec.name,
                rec.sequence.len()
            ));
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
        let ci = annotations.by_chrom.get(&rec.name);

        for s in 0..=n - (spacer_len + pam_len) {
            match enzyme {
                CasEnzyme::SpCas9 => {
                    let pam_fwd = [seq[s + 20], seq[s + 21], seq[s + 22]];
                    if let Some(pam_class) = matches_spcas9_pam_bytes(&pam_fwd, include_nag) {
                        if let (Some(spacer_2bit), Some(pam_2bit)) =
                            (encode_spacer_2bit(&seq[s..s + 20]), encode_pam_2bit(&pam_fwd))
                        {
                            let (region, gene_id) =
                                classify_locus_region(ci, s as u32, (s + 20) as u32);
                            sites.push(SiteRecord {
                                spacer_2bit,
                                pos: s as u32,
                                chr_id,
                                flags: SiteRecord::pack_flags(1, pam_class, region),
                                gene_id,
                                pam_2bit,
                            });
                        }
                    }

                    let pam_rev = [
                        complement_base(seq[s + 2]),
                        complement_base(seq[s + 1]),
                        complement_base(seq[s]),
                    ];
                    if let Some(pam_class) = matches_spcas9_pam_bytes(&pam_rev, include_nag) {
                        revcomp_bytes(&seq[s + 3..s + 23], &mut rc_spacer_buf[..20]);
                        if let (Some(spacer_2bit), Some(pam_2bit)) = (
                            encode_spacer_2bit(&rc_spacer_buf[..20]),
                            encode_pam_2bit(&pam_rev),
                        ) {
                            let (region, gene_id) =
                                classify_locus_region(ci, (s + 3) as u32, (s + 23) as u32);
                            sites.push(SiteRecord {
                                spacer_2bit,
                                pos: (s + 3) as u32,
                                chr_id,
                                flags: SiteRecord::pack_flags(-1, pam_class, region),
                                gene_id,
                                pam_2bit,
                            });
                        }
                    }
                }
                CasEnzyme::SaCas9 => {
                    let pam_fwd = [
                        seq[s + 21],
                        seq[s + 22],
                        seq[s + 23],
                        seq[s + 24],
                        seq[s + 25],
                        seq[s + 26],
                    ];
                    if let Some(pam_class) = matches_sacas9_pam_bytes(&pam_fwd) {
                        if let (Some(spacer_2bit), Some(pam_2bit)) =
                            (encode_spacer_2bit(&seq[s..s + 21]), encode_pam_2bit(&pam_fwd))
                        {
                            let (region, gene_id) =
                                classify_locus_region(ci, s as u32, (s + 21) as u32);
                            sites.push(SiteRecord {
                                spacer_2bit,
                                pos: s as u32,
                                chr_id,
                                flags: SiteRecord::pack_flags(1, pam_class, region),
                                gene_id,
                                pam_2bit,
                            });
                        }
                    }

                    revcomp_bytes(&seq[s..s + 6], &mut rc_pam_buf[..6]);
                    let pam_rev = [
                        rc_pam_buf[0],
                        rc_pam_buf[1],
                        rc_pam_buf[2],
                        rc_pam_buf[3],
                        rc_pam_buf[4],
                        rc_pam_buf[5],
                    ];
                    if let Some(pam_class) = matches_sacas9_pam_bytes(&pam_rev) {
                        revcomp_bytes(&seq[s + 6..s + 27], &mut rc_spacer_buf[..21]);
                        if let (Some(spacer_2bit), Some(pam_2bit)) = (
                            encode_spacer_2bit(&rc_spacer_buf[..21]),
                            encode_pam_2bit(&pam_rev),
                        ) {
                            let (region, gene_id) =
                                classify_locus_region(ci, (s + 6) as u32, (s + 27) as u32);
                            sites.push(SiteRecord {
                                spacer_2bit,
                                pos: (s + 6) as u32,
                                chr_id,
                                flags: SiteRecord::pack_flags(-1, pam_class, region),
                                gene_id,
                                pam_2bit,
                            });
                        }
                    }
                }
                CasEnzyme::Cas12a => {
                    let pam_fwd = [seq[s], seq[s + 1], seq[s + 2], seq[s + 3]];
                    if let Some(pam_class) = matches_cas12a_pam_bytes(&pam_fwd) {
                        if let (Some(spacer_2bit), Some(pam_2bit)) = (
                            encode_spacer_2bit(&seq[s + 4..s + 27]),
                            encode_pam_2bit(&pam_fwd),
                        ) {
                            let (region, gene_id) =
                                classify_locus_region(ci, (s + 4) as u32, (s + 27) as u32);
                            sites.push(SiteRecord {
                                spacer_2bit,
                                pos: (s + 4) as u32,
                                chr_id,
                                flags: SiteRecord::pack_flags(1, pam_class, region),
                                gene_id,
                                pam_2bit,
                            });
                        }
                    }

                    revcomp_bytes(&seq[s + 23..s + 27], &mut rc_pam_buf[..4]);
                    let pam_rev = [rc_pam_buf[0], rc_pam_buf[1], rc_pam_buf[2], rc_pam_buf[3]];
                    if let Some(pam_class) = matches_cas12a_pam_bytes(&pam_rev) {
                        revcomp_bytes(&seq[s..s + 23], &mut rc_spacer_buf[..23]);
                        if let (Some(spacer_2bit), Some(pam_2bit)) = (
                            encode_spacer_2bit(&rc_spacer_buf[..23]),
                            encode_pam_2bit(&pam_rev),
                        ) {
                            let (region, gene_id) =
                                classify_locus_region(ci, s as u32, (s + 23) as u32);
                            sites.push(SiteRecord {
                                spacer_2bit,
                                pos: s as u32,
                                chr_id,
                                flags: SiteRecord::pack_flags(-1, pam_class, region),
                                gene_id,
                                pam_2bit,
                            });
                        }
                    }
                }
            }
        }
    }

    if (sites.len() as u64) > MAX_NUM_SITES || sites.len() > u32::MAX as usize {
        return Err(format!(
            "Indexed PAM site count {} exceeds maximum supported capacity",
            sites.len()
        ));
    }
    for gene in &annotations.genes {
        if gene.len() > MAX_NAME_LEN {
            return Err(format!(
                "Gene name '{}' length {} exceeds maximum {}",
                gene,
                gene.len(),
                MAX_NAME_LEN
            ));
        }
    }

    let seed_offsets = enzyme.seed_offsets();
    let mut seed_offsets_csr: [Vec<u64>; NUM_SEED_PARTITIONS] =
        std::array::from_fn(|_| vec![0u64; SEED_BUCKETS + 1]);
    let mut seed_entries: [Vec<u32>; NUM_SEED_PARTITIONS] =
        std::array::from_fn(|_| vec![0u32; sites.len()]);

    for p in 0..NUM_SEED_PARTITIONS {
        let mut counts = vec![0u64; SEED_BUCKETS];
        let off = seed_offsets[p];
        for site in &sites {
            counts[extract_4mer_bucket(site.spacer_2bit, off)] += 1;
        }
        let mut running = 0u64;
        for b in 0..SEED_BUCKETS {
            seed_offsets_csr[p][b] = running;
            running += counts[b];
        }
        seed_offsets_csr[p][SEED_BUCKETS] = running;

        let mut cursors = seed_offsets_csr[p][..SEED_BUCKETS].to_vec();
        for (idx, site) in sites.iter().enumerate() {
            let b = extract_4mer_bucket(site.spacer_2bit, off);
            seed_entries[p][cursors[b] as usize] = idx as u32;
            cursors[b] += 1;
        }
    }

    if let Some(parent) = output_path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create '{}': {}", parent.display(), e))?;
    }
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = PVGENOME_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let out_name = output_path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "index.pvgenome".to_string());
    let tmp_path = output_path.with_file_name(format!(
        ".{}.tmp.{}.{}.{}",
        out_name,
        std::process::id(),
        nanos,
        seq
    ));

    let write_res: Result<(), String> = (|| {
        let file = File::create(&tmp_path)
            .map_err(|e| format!("Failed to create '{}': {}", tmp_path.display(), e))?;
        let mut w = BufWriter::new(file);

        w.write_all(PVGENOME_MAGIC).map_err(|e| e.to_string())?;
        w.write_all(&PVGENOME_VERSION.to_le_bytes())
            .map_err(|e| e.to_string())?;
        w.write_all(&[
            enzyme as u8,
            spacer_len as u8,
            if include_nag { 1 } else { 0 },
            0u8,
        ])
        .map_err(|e| e.to_string())?;
        w.write_all(&(chroms.len() as u32).to_le_bytes())
            .map_err(|e| e.to_string())?;
        w.write_all(&(annotations.genes.len() as u32).to_le_bytes())
            .map_err(|e| e.to_string())?;
        w.write_all(&(sites.len() as u64).to_le_bytes())
            .map_err(|e| e.to_string())?;
        w.write_all(&(gid_bytes.len() as u32).to_le_bytes())
            .map_err(|e| e.to_string())?;
        w.write_all(gid_bytes).map_err(|e| e.to_string())?;

        for chr in &chroms {
            let nb = chr.name.as_bytes();
            let nb_len = u16::try_from(nb.len())
                .map_err(|_| format!("Chromosome name '{}' exceeds u16 length", chr.name))?;
            w.write_all(&nb_len.to_le_bytes())
                .map_err(|e| e.to_string())?;
            w.write_all(nb).map_err(|e| e.to_string())?;
            w.write_all(&chr.length.to_le_bytes())
                .map_err(|e| e.to_string())?;
        }
        for gene in &annotations.genes {
            let gb = gene.as_bytes();
            let gb_len = u16::try_from(gb.len())
                .map_err(|_| format!("Gene name '{}' exceeds u16 length", gene))?;
            w.write_all(&gb_len.to_le_bytes())
                .map_err(|e| e.to_string())?;
            w.write_all(gb).map_err(|e| e.to_string())?;
        }
        for site in &sites {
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
            for &off in &seed_offsets_csr[p] {
                w.write_all(&off.to_le_bytes()).map_err(|e| e.to_string())?;
            }
            for &entry in &seed_entries[p] {
                w.write_all(&entry.to_le_bytes())
                    .map_err(|e| e.to_string())?;
            }
        }
        w.flush().map_err(|e| e.to_string())?;
        w.get_ref().sync_all().map_err(|e| e.to_string())?;
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    crate::vault::atomic_replace_file(&tmp_path, output_path)?;
    let meta = fs::metadata(output_path).map_err(|e| e.to_string())?;

    Ok(GenomeIndexInfo {
        id: genome_id.to_string(),
        file_name: output_path
            .file_name()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_default(),
        path: output_path.to_string_lossy().into_owned(),
        enzyme: enzyme.as_str().to_string(),
        spacer_length: spacer_len as u8,
        include_nag,
        num_chroms: chroms.len() as u32,
        num_genes: annotations.genes.len() as u32,
        num_sites: sites.len() as u64,
        file_size_bytes: meta.len(),
    })
}

fn csr_bucket_slice<'a>(
    index: &'a GenomeIndex,
    partition: usize,
    bucket: usize,
) -> Result<&'a [u32], String> {
    let csr = index
        .seed_offsets_csr
        .get(partition)
        .ok_or_else(|| format!("Corrupt genome index: missing CSR partition {}", partition))?;
    let start_u64 = *csr.get(bucket).ok_or_else(|| {
        format!(
            "Corrupt genome index: CSR start bucket {} out of bounds",
            bucket
        )
    })?;
    let end_u64 = *csr.get(bucket + 1).ok_or_else(|| {
        format!(
            "Corrupt genome index: CSR end bucket {} out of bounds",
            bucket
        )
    })?;
    if start_u64 > end_u64 {
        return Err(format!(
            "Corrupt genome index: inverted CSR range {}..{}",
            start_u64, end_u64
        ));
    }
    let start = usize::try_from(start_u64)
        .map_err(|_| "Corrupt genome index: CSR start offset overflow".to_string())?;
    let end = usize::try_from(end_u64)
        .map_err(|_| "Corrupt genome index: CSR end offset overflow".to_string())?;
    index
        .seed_entries
        .get(partition)
        .and_then(|entries| entries.get(start..end))
        .ok_or_else(|| {
            format!(
                "Corrupt genome index: CSR slice {}..{} out of bounds for partition {}",
                start, end, partition
            )
        })
}

fn search_index(
    index: &GenomeIndex,
    guide_spacer: &str,
    max_mm: u8,
    include_nag: bool,
    allow_bulge: bool,
    max_hits: usize,
) -> Result<OffTargetSearchReport, String> {
    let t0 = Instant::now();
    let clean = guide_spacer.trim().to_ascii_uppercase().replace('U', "T");
    let expected_len = index.header.spacer_len as usize;
    if clean.len() != expected_len {
        return Err(format!(
            "Guide spacer length {} does not match {} index spacer length {}",
            clean.len(),
            index.header.enzyme.as_str(),
            expected_len
        ));
    }
    let guide_2bit = encode_spacer_2bit(clean.as_bytes())
        .ok_or_else(|| format!("Spacer '{}' contains non-ACGT bases", clean))?;

    let mm_cap = max_mm.min(4);
    let seed_offsets = index.header.enzyme.seed_offsets();
    let mut seen = HashSet::<u32>::new();
    let mut candidates = Vec::<u32>::new();

    for p in 0..NUM_SEED_PARTITIONS {
        let bucket = extract_4mer_bucket(guide_2bit, seed_offsets[p]);
        for &site_idx in csr_bucket_slice(index, p, bucket)? {
            if seen.insert(site_idx) {
                candidates.push(site_idx);
            }
        }
    }

    if allow_bulge {
        for p in 0..NUM_SEED_PARTITIONS {
            let off = seed_offsets[p];
            for shift in [-1isize, 1isize] {
                let s_off = off as isize + shift;
                if s_off >= 0 && (s_off as usize) + SEED_KMER_LEN <= expected_len {
                    let bucket = extract_4mer_bucket(guide_2bit, s_off as usize);
                    for &site_idx in csr_bucket_slice(index, p, bucket)? {
                        if seen.insert(site_idx) {
                            candidates.push(site_idx);
                        }
                    }
                }
            }
        }
    }

    let pam_len = index.header.enzyme.pam_len();
    let mut hits = Vec::<(RegionClass, OffTargetHitDto)>::new();
    let mut exact_seen = 0usize;

    for site_idx in candidates {
        let site = index.sites.get(site_idx as usize).ok_or_else(|| {
            format!(
                "Corrupt genome index: site index {} out of bounds (len {})",
                site_idx,
                index.sites.len()
            )
        })?;
        if !include_nag && site.pam_class() == PamClass::Nag {
            continue;
        }

        let mm = mismatch_count_2bit(guide_2bit, site.spacer_2bit, expected_len);
        let (final_mm, bulge_type, bulge_pos, mm_positions) = if mm <= mm_cap {
            (
                mm,
                BulgeType::None,
                None,
                mismatch_positions_2bit(guide_2bit, site.spacer_2bit, expected_len),
            )
        } else if allow_bulge {
            if let Some((b_mm, b_type, b_pos, b_mm_pos)) =
                detect_1bp_bulge_2bit(guide_2bit, site.spacer_2bit, expected_len, mm_cap.min(2))
            {
                (b_mm, b_type, Some(b_pos), b_mm_pos)
            } else {
                continue;
            }
        } else {
            continue;
        };

        if final_mm == 0 && bulge_type == BulgeType::None && site.pam_class() == PamClass::Canonical
        {
            exact_seen += 1;
            if exact_seen == 1 {
                continue;
            }
        }

        let pam_str = decode_pam_2bit(site.pam_2bit, pam_len);
        let spacer_str = decode_spacer_2bit(site.spacer_2bit, expected_len);
        let mit_score =
            compute_mit_hit_score(&mm_positions, expected_len, site.pam_class(), bulge_type);
        let cfd_score = compute_cfd_hit_score_2bit(
            guide_2bit,
            site.spacer_2bit,
            expected_len,
            &mm_positions,
            &pam_str,
            index.header.enzyme,
            bulge_type,
        );
        let region_class = site.region_class();
        let gene = if site.gene_id > 0 {
            index.genes.get(site.gene_id as usize).cloned()
        } else {
            None
        };
        let chr_name = index
            .chroms
            .get(site.chr_id as usize)
            .ok_or_else(|| {
                format!(
                    "Corrupt genome index: chromosome id {} out of bounds (len {})",
                    site.chr_id,
                    index.chroms.len()
                )
            })?
            .name
            .clone();

        hits.push((
            region_class,
            OffTargetHitDto {
                chromosome: chr_name,
                position: site.pos,
                strand: site.strand(),
                spacer: spacer_str,
                pam: pam_str,
                mismatches: final_mm,
                mismatch_positions: mm_positions,
                bulge_type: bulge_type.as_str().to_string(),
                bulge_position: bulge_pos,
                mit_score,
                cfd_score,
                region_class: region_class.as_str().to_string(),
                gene,
            },
        ));
    }

    let mit_sum: f64 = hits.iter().map(|(_, h)| h.mit_score).sum();
    let cfd_sum: f64 = hits.iter().map(|(_, h)| h.cfd_score).sum();
    let mit_specificity = ((100.0 / (1.0 + mit_sum)) * 10.0).round() / 10.0;
    let cfd_specificity = ((100.0 / (1.0 + cfd_sum)) * 10.0).round() / 10.0;

    let total_off_targets = hits.len();
    let mut exonic_off_targets = 0usize;
    let mut intronic_off_targets = 0usize;
    let mut intergenic_off_targets = 0usize;
    for (rc, _) in &hits {
        match rc {
            RegionClass::Cds | RegionClass::Exon | RegionClass::Utr => exonic_off_targets += 1,
            RegionClass::Intron => intronic_off_targets += 1,
            RegionClass::Intergenic => intergenic_off_targets += 1,
        }
    }

    hits.sort_by(|(ra, a), (rb, b)| {
        let a_ex = ra.is_exonic_or_cds();
        let b_ex = rb.is_exonic_or_cds();
        b_ex.cmp(&a_ex)
            .then_with(|| rb.cmp(ra))
            .then_with(|| a.mismatches.cmp(&b.mismatches))
            .then_with(|| {
                b.cfd_score
                    .partial_cmp(&a.cfd_score)
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
            .then_with(|| a.chromosome.cmp(&b.chromosome))
            .then_with(|| a.position.cmp(&b.position))
    });

    if hits.len() > max_hits {
        hits.truncate(max_hits);
    }

    let elapsed_ms = (t0.elapsed().as_secs_f64() * 1000.0 * 100.0).round() / 100.0;

    Ok(OffTargetSearchReport {
        spacer: clean,
        cas_enzyme: index.header.enzyme.as_str().to_string(),
        genome_id: index.header.genome_id.clone(),
        source: "tauri".to_string(),
        mit_specificity,
        cfd_specificity,
        total_off_targets,
        exonic_off_targets,
        intronic_off_targets,
        intergenic_off_targets,
        hits: hits.into_iter().map(|(_, dto)| dto).collect(),
        elapsed_ms,
    })
}

pub fn list_genomes_in_dir(dir: &Path) -> Result<Vec<GenomeIndexInfo>, String> {
    if !dir.exists() {
        return Ok(Vec::new());
    }
    let entries =
        fs::read_dir(dir).map_err(|e| format!("Failed to read '{}': {}", dir.display(), e))?;
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        if path.extension().and_then(|s| s.to_str()) != Some("pvgenome") {
            continue;
        }
        let file = match File::open(&path) {
            Ok(f) => f,
            Err(_) => continue,
        };
        let mut reader = BufReader::new(file);
        if let Ok(hdr) = read_header_from_reader(&mut reader) {
            let file_size_bytes = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
            out.push(GenomeIndexInfo {
                id: hdr.genome_id,
                file_name: path
                    .file_name()
                    .map(|s| s.to_string_lossy().into_owned())
                    .unwrap_or_default(),
                path: path.to_string_lossy().into_owned(),
                enzyme: hdr.enzyme.as_str().to_string(),
                spacer_length: hdr.spacer_len,
                include_nag: hdr.include_nag,
                num_chroms: hdr.num_chroms,
                num_genes: hdr.num_genes,
                num_sites: hdr.num_sites,
                file_size_bytes,
            });
        }
    }
    out.sort_by(|a, b| a.id.cmp(&b.id).then_with(|| a.enzyme.cmp(&b.enzyme)));
    Ok(out)
}

/// List all installed `.pvgenome` indices in `<app_data_dir>/pstash/genomes/`.
#[tauri::command]
pub async fn crispr_list_genomes(
    genomes_dir: State<'_, CrisprGenomesDir>,
) -> Result<Vec<GenomeIndexInfo>, String> {
    let dir = genomes_dir.get();
    tokio::task::spawn_blocking(move || list_genomes_in_dir(&dir))
        .await
        .map_err(|e| format!("Failed joining genome list task: {}", e))?
}

fn resolve_genome_index_path(
    dir: &Path,
    clean_id: &str,
    raw_id: &str,
    requested_enzyme: Option<CasEnzyme>,
) -> Result<PathBuf, String> {
    if let Some(req_cas) = requested_enzyme {
        let keyed_path = dir.join(format!("{}.{}.pvgenome", clean_id, req_cas.file_slug()));
        if keyed_path.is_file() {
            return Ok(keyed_path);
        }
        let legacy_path = dir.join(format!("{}.pvgenome", clean_id));
        if legacy_path.is_file() {
            if let Ok(f) = File::open(&legacy_path) {
                let mut r = BufReader::new(f);
                if let Ok(hdr) = read_header_from_reader(&mut r) {
                    if hdr.enzyme == req_cas {
                        return Ok(legacy_path);
                    }
                }
            }
        }
    } else {
        for slug in ["spcas9", "sacas9", "cas12a"] {
            let candidate = dir.join(format!("{}.{}.pvgenome", clean_id, slug));
            if candidate.is_file() {
                return Ok(candidate);
            }
        }
        let legacy_path = dir.join(format!("{}.pvgenome", clean_id));
        if legacy_path.is_file() {
            return Ok(legacy_path);
        }
    }

    let mut available_enzymes = Vec::new();
    if dir.is_dir() {
        if let Ok(entries) = fs::read_dir(dir) {
            for entry in entries.flatten() {
                let p = entry.path();
                if p.extension().and_then(|s| s.to_str()) == Some("pvgenome") {
                    if let Ok(f) = File::open(&p) {
                        let mut r = BufReader::new(f);
                        if let Ok(hdr) = read_header_from_reader(&mut r) {
                            if hdr.genome_id == clean_id || hdr.genome_id == raw_id {
                                if let Some(req_cas) = requested_enzyme {
                                    if hdr.enzyme == req_cas {
                                        return Ok(p);
                                    }
                                    available_enzymes.push(hdr.enzyme.as_str().to_string());
                                } else {
                                    return Ok(p);
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    if let Some(req_cas) = requested_enzyme {
        if !available_enzymes.is_empty() {
            return Err(format!(
                "Genome index '{}' for {} not found in '{}' (available enzymes for '{}': {})",
                clean_id,
                req_cas.as_str(),
                dir.display(),
                clean_id,
                available_enzymes.join(", ")
            ));
        }
        return Err(format!(
            "Genome index '{}.{}.pvgenome' for {} not found in '{}'",
            clean_id,
            req_cas.file_slug(),
            req_cas.as_str(),
            dir.display()
        ));
    }

    Err(format!(
        "Genome index '{}.pvgenome' not found in '{}'",
        clean_id,
        dir.display()
    ))
}

pub fn build_genome_index_scoped(
    genomes_dir: &Path,
    vault_scope: &MobileVaultScope,
    fasta_path: &str,
    gtf_path: Option<&str>,
    genome_id: &str,
    enzyme: Option<&str>,
    include_nag: Option<bool>,
) -> Result<GenomeIndexInfo, String> {
    let clean_id = sanitize_genome_id(genome_id)?;
    let cas = CasEnzyme::from_str_name(enzyme.unwrap_or("SpCas9"))?;
    let nag = include_nag.unwrap_or(true);

    let fasta = vault_scope.validate_path(Path::new(fasta_path))?;
    if !fasta.is_file() {
        return Err(format!("FASTA file not found: '{}'", fasta_path));
    }

    let gtf_buf = if let Some(raw_gtf) = gtf_path.filter(|s| !s.trim().is_empty()) {
        let valid_gtf = vault_scope.validate_path(Path::new(raw_gtf))?;
        if !valid_gtf.is_file() {
            return Err(format!(
                "GTF/GFF file not found: '{}'",
                valid_gtf.display()
            ));
        }
        Some(valid_gtf)
    } else {
        None
    };

    let out_path = genomes_dir.join(format!("{}.{}.pvgenome", clean_id, cas.file_slug()));
    build_and_save_pvgenome(&fasta, gtf_buf.as_deref(), &out_path, &clean_id, cas, nag)
}

/// Build a `.pvgenome` index from FASTA (+ optional GTF/GFF3 inside the OSI Vault) into
/// `<app_data_dir>/pstash/genomes/<genome_id>.<enzyme>.pvgenome`.
#[tauri::command]
pub async fn crispr_build_genome_index(
    genomes_dir: State<'_, CrisprGenomesDir>,
    vault_scope: State<'_, MobileVaultScope>,
    fasta_path: String,
    gtf_path: Option<String>,
    genome_id: String,
    enzyme: Option<String>,
    include_nag: Option<bool>,
) -> Result<GenomeIndexInfo, String> {
    let dir = genomes_dir.get();
    let scope = vault_scope.inner().clone();

    tokio::task::spawn_blocking(move || {
        build_genome_index_scoped(
            &dir,
            &scope,
            &fasta_path,
            gtf_path.as_deref(),
            &genome_id,
            enzyme.as_deref(),
            include_nag,
        )
    })
    .await
    .map_err(|e| format!("Failed joining index build task: {}", e))?
}

pub fn search_offtargets_in_dir(
    dir: &Path,
    request: &SearchOffTargetsRequest,
) -> Result<Vec<OffTargetSearchReport>, String> {
    let clean_id = sanitize_genome_id(&request.genome_id)?;
    let requested_enzyme = request
        .cas_enzyme
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map(CasEnzyme::from_str_name)
        .transpose()?;
    let max_mm = request.max_mismatches.unwrap_or(4);
    let include_nag = request.include_nag.unwrap_or(true);
    let allow_bulge = request.allow_bulge.unwrap_or(false);
    let max_hits = request.max_hits.unwrap_or(200);

    let index_path =
        resolve_genome_index_path(dir, &clean_id, &request.genome_id, requested_enzyme)?;
    let index = load_pvgenome(&index_path)?;

    let mut reports = Vec::with_capacity(request.spacers.len());
    for spacer in &request.spacers {
        reports.push(search_index(
            &index,
            spacer,
            max_mm,
            include_nag,
            allow_bulge,
            max_hits,
        )?);
    }
    Ok(reports)
}

/// Search candidate spacers against an installed `.pvgenome` index in `<app_data_dir>/pstash/genomes/`.
#[tauri::command]
pub async fn crispr_search_offtargets(
    genomes_dir: State<'_, CrisprGenomesDir>,
    request: SearchOffTargetsRequest,
) -> Result<Vec<OffTargetSearchReport>, String> {
    let dir = genomes_dir.get();
    tokio::task::spawn_blocking(move || search_offtargets_in_dir(&dir, &request))
        .await
        .map_err(|e| format!("Failed joining off-target search task: {}", e))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn unique_tmp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let seq = PVGENOME_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "pstash_mobile_crispr_{}_{}_{}_{}",
            label,
            std::process::id(),
            nanos,
            seq
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn make_raw_header(num_chroms: u32, num_genes: u32, num_sites: u64, gid_len: u32) -> Vec<u8> {
        let mut buf = Vec::new();
        buf.extend_from_slice(PVGENOME_MAGIC);
        buf.extend_from_slice(&PVGENOME_VERSION.to_le_bytes());
        buf.extend_from_slice(&[0u8, 20u8, 1u8, 0u8]);
        buf.extend_from_slice(&num_chroms.to_le_bytes());
        buf.extend_from_slice(&num_genes.to_le_bytes());
        buf.extend_from_slice(&num_sites.to_le_bytes());
        buf.extend_from_slice(&gid_len.to_le_bytes());
        buf
    }

    #[test]
    fn builds_lists_and_searches_synthetic_spcas9_pvgenome_with_exact_and_1mm_hits() {
        let work = unique_tmp_dir("e2e");
        let vault_dir = work.join("vault");
        let genomes_dir = work.join("genomes");
        fs::create_dir_all(&vault_dir).unwrap();
        fs::create_dir_all(&genomes_dir).unwrap();

        // On-target 20bp spacer: GAGTCCGAGCAGAAGAAGAA + PAM AGG
        // 1-mismatch off-target (pos 0: A instead of G): AAGTCCGAGCAGAAGAAGAA + PAM TGG
        let exact_spacer = "GAGTCCGAGCAGAAGAAGAA";
        let one_mm_spacer = "AAGTCCGAGCAGAAGAAGAA";
        let fasta_seq = format!(
            ">chr1\nTTTTT{}AGGTTTTTTTTTT{}TGGTTTTT\n",
            exact_spacer, one_mm_spacer
        );
        let fasta_path = vault_dir.join("mini_genome.fa");
        fs::write(&fasta_path, fasta_seq).unwrap();

        // Annotate the 1-mismatch locus (0-based start = 5 + 23 + 10 = 38, end = 58 -> 1-based 39..58) as CDS of GENE1
        let gtf_path = vault_dir.join("mini_genome.gtf");
        fs::write(
            &gtf_path,
            "chr1\tsynth\tCDS\t39\t58\t.\t+\t0\tgene_id \"G1\"; gene_name \"EMX1\";\n",
        )
        .unwrap();

        let scope = MobileVaultScope::new(vault_dir.clone());
        let built = build_genome_index_scoped(
            &genomes_dir,
            &scope,
            "mini_genome.fa",
            Some("mini_genome.gtf"),
            "mini_hg38",
            Some("SpCas9"),
            Some(true),
        )
        .expect("build synthetic .pvgenome");

        assert_eq!(built.id, "mini_hg38");
        assert_eq!(built.enzyme, "SpCas9");
        assert_eq!(built.spacer_length, 20);
        assert!(built.num_sites >= 2);

        // Verify listing picks up the compiled index
        let listed = list_genomes_in_dir(&genomes_dir).expect("list genomes");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, "mini_hg38");
        assert_eq!(listed[0].file_name, "mini_hg38.spcas9.pvgenome");

        // Search the exact spacer: first exact on-target is excluded, 1-mm off-target is returned
        let req = SearchOffTargetsRequest {
            genome_id: "mini_hg38".to_string(),
            spacers: vec![exact_spacer.to_string()],
            cas_enzyme: Some("SpCas9".to_string()),
            max_mismatches: Some(2),
            include_nag: Some(true),
            allow_bulge: Some(false),
            max_hits: Some(50),
        };
        let reports = search_offtargets_in_dir(&genomes_dir, &req).expect("search off-targets");
        assert_eq!(reports.len(), 1);
        let report = &reports[0];
        assert_eq!(report.spacer, exact_spacer);
        assert_eq!(report.cas_enzyme, "SpCas9");
        assert_eq!(report.genome_id, "mini_hg38");
        assert_eq!(report.total_off_targets, 1);
        assert_eq!(report.exonic_off_targets, 1);

        let hit = &report.hits[0];
        assert_eq!(hit.chromosome, "chr1");
        assert_eq!(hit.position, 38);
        assert_eq!(hit.strand, 1);
        assert_eq!(hit.spacer, one_mm_spacer);
        assert_eq!(hit.pam, "TGG");
        assert_eq!(hit.mismatches, 1);
        assert_eq!(hit.mismatch_positions, vec![0]);
        assert_eq!(hit.region_class, "CDS");
        assert_eq!(hit.gene.as_deref(), Some("EMX1"));
        assert!((hit.mit_score - 1.0).abs() < 1e-6, "pos 0 MIT weight is 0.0 -> hit score 1.0");
        assert!(hit.cfd_score > 0.0 && hit.cfd_score <= 1.0);
        assert!(report.mit_specificity > 0.0 && report.mit_specificity < 100.0);
        assert!(report.cfd_specificity > 0.0 && report.cfd_specificity < 100.0);

        let _ = fs::remove_dir_all(&work);
    }

    #[test]
    fn enforces_vault_scope_on_build_genome_index_inputs() {
        let work = unique_tmp_dir("scope");
        let vault_dir = work.join("vault");
        let outside_dir = work.join("outside");
        let genomes_dir = work.join("genomes");
        fs::create_dir_all(&vault_dir).unwrap();
        fs::create_dir_all(&outside_dir).unwrap();
        fs::create_dir_all(&genomes_dir).unwrap();

        let outside_fa = outside_dir.join("secret.fa");
        fs::write(&outside_fa, ">chr1\nACGTACGTACGTACGTACGTAGG\n").unwrap();

        let scope = MobileVaultScope::new(vault_dir);
        let err = build_genome_index_scoped(
            &genomes_dir,
            &scope,
            &outside_fa.to_string_lossy(),
            None,
            "evil",
            Some("SpCas9"),
            Some(true),
        )
        .unwrap_err();
        assert!(err.contains("Access denied"), "unexpected error: {}", err);

        let _ = fs::remove_dir_all(&work);
    }

    #[test]
    fn rejects_excessive_pvgenome_header_bounds() {
        let bad_chroms = make_raw_header(MAX_NUM_CHROMS + 1, 0, 0, 4);
        assert!(read_header_from_reader(&mut Cursor::new(bad_chroms)).is_err());

        let bad_genes = make_raw_header(1, MAX_NUM_GENES + 1, 0, 4);
        assert!(read_header_from_reader(&mut Cursor::new(bad_genes)).is_err());

        let bad_sites = make_raw_header(1, 1, MAX_NUM_SITES + 1, 4);
        assert!(read_header_from_reader(&mut Cursor::new(bad_sites)).is_err());

        let bad_gid = make_raw_header(1, 1, 0, (MAX_GID_LEN + 1) as u32);
        assert!(read_header_from_reader(&mut Cursor::new(bad_gid)).is_err());
    }

    #[test]
    fn search_index_returns_error_on_corrupt_csr_or_site_bounds() {
        let spacer = "GAGTCCGAGCAGAAGAAGAA";
        let spacer_2bit = encode_spacer_2bit(spacer.as_bytes()).unwrap();
        let bad_csr_index = GenomeIndex {
            header: GenomeHeader {
                genome_id: "corrupt".to_string(),
                enzyme: CasEnzyme::SpCas9,
                spacer_len: 20,
                include_nag: true,
                num_chroms: 0,
                num_genes: 0,
                num_sites: 0,
            },
            chroms: vec![],
            genes: vec![],
            sites: vec![],
            seed_offsets_csr: std::array::from_fn(|_| {
                let mut v = vec![0u64; SEED_BUCKETS + 1];
                v[SEED_BUCKETS] = 999;
                for slot in v.iter_mut().take(SEED_BUCKETS) {
                    *slot = 500;
                }
                v
            }),
            seed_entries: std::array::from_fn(|_| vec![]),
        };
        assert!(search_index(&bad_csr_index, spacer, 4, true, false, 100).is_err());

        let matched_bucket = extract_4mer_bucket(spacer_2bit, 0);
        let bad_chr_index = GenomeIndex {
            header: GenomeHeader {
                genome_id: "corrupt_chr".to_string(),
                enzyme: CasEnzyme::SpCas9,
                spacer_len: 20,
                include_nag: true,
                num_chroms: 0,
                num_genes: 0,
                num_sites: 1,
            },
            chroms: vec![],
            genes: vec![],
            sites: vec![SiteRecord {
                spacer_2bit: spacer_2bit ^ 0x3,
                pos: 100,
                chr_id: 99,
                flags: SiteRecord::pack_flags(1, PamClass::Canonical, RegionClass::Intergenic),
                gene_id: 0,
                pam_2bit: encode_pam_2bit(b"AGG").unwrap(),
            }],
            seed_offsets_csr: std::array::from_fn(|p| {
                let mut v = vec![0u64; SEED_BUCKETS + 1];
                if p == 0 {
                    for x in v.iter_mut().skip(matched_bucket + 1) {
                        *x = 1;
                    }
                }
                v
            }),
            seed_entries: std::array::from_fn(|p| if p == 0 { vec![0u32] } else { vec![] }),
        };
        assert!(search_index(&bad_chr_index, spacer, 4, true, false, 100).is_err());
    }

    #[test]
    fn gtf_gene_name_uses_exact_key_match_not_substring() {
        assert_eq!(extract_gtf_gene_name("PMID=12345;Parent_ID=p0"), None);
        assert_eq!(
            extract_gtf_gene_name("PMID=12345;Parent_ID=p0;ID=BRCA1"),
            Some("BRCA1".to_string())
        );
        assert_eq!(
            extract_gtf_gene_name("transcript_id \"T1\"; gene_id \"G1\"; gene_name \"TP53\";"),
            Some("TP53".to_string())
        );
    }

    #[test]
    fn resolves_distinct_cas_enzyme_pvgenome_indices_without_overwrite() {
        let dir = unique_tmp_dir("multi_cas");

        let fasta = dir.join("mini.fa");
        fs::write(
            &fasta,
            ">chr1\nTTTAAAGAGTCCGAGCAGAAGAAGAATGGATCGTACGTACGTACGTAAGG\n",
        )
        .unwrap();

        let sp_out = dir.join("hg38.spcas9.pvgenome");
        let cas12_out = dir.join("hg38.cas12a.pvgenome");
        build_and_save_pvgenome(&fasta, None, &sp_out, "hg38", CasEnzyme::SpCas9, true).unwrap();
        build_and_save_pvgenome(&fasta, None, &cas12_out, "hg38", CasEnzyme::Cas12a, true).unwrap();

        assert_eq!(
            resolve_genome_index_path(&dir, "hg38", "hg38", Some(CasEnzyme::SpCas9)).unwrap(),
            sp_out
        );
        assert_eq!(
            resolve_genome_index_path(&dir, "hg38", "hg38", Some(CasEnzyme::Cas12a)).unwrap(),
            cas12_out
        );
        assert!(resolve_genome_index_path(&dir, "hg38", "hg38", Some(CasEnzyme::SaCas9)).is_err());

        let _ = fs::remove_dir_all(&dir);
    }
}
