const COMMANDS: &[&str] = &[
    "api_proxy_request",
    "vault_set_root",
    "vault_list",
    "vault_read_dir",
    "vault_read_file",
    "vault_write_file",
    "vault_delete_file",
    "crispr_list_genomes",
    "crispr_search_offtargets",
    "crispr_build_genome_index",
    "get_pending_open_files",
    "get_platform_info",
];

fn main() {
    tauri_plugin::Builder::new(COMMANDS).build();
}
