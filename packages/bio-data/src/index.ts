/**
 * @pstash/bio-data
 * Curated open scientific datasets (REBASE enzymes, common plasmid features,
 * Potapov overhang fidelity matrices, codon tables, DNA ladders, CRISPR models).
 *
 * Zero runtime dependencies; structurally compatible with @pstash/bio-core types.
 */

export const BIO_DATA_VERSION = "0.2.3" as const;

export * from "./rebase-enzymes";
export * from "./common-features";
export * from "./protein-features";
export * from "./potapov-fidelity";
export * from "./codon-tables";
export * from "./dna-ladders";
export * from "./crispr-models";
