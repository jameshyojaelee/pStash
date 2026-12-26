<div align="center">

<img src="docs/assets/pstash-icon.svg" alt="pStash Logo" width="96" height="96" />

<h1>pStash</h1>

<p><strong>Open-source plasmid design and cloning software.</strong><br/>
Open your SnapGene or GenBank files, design primers and guides, and simulate the cloning before you order anything.</p>

<p>
  <a href="https://jameshyojaelee.github.io/pStash/download/#mac"><img src="docs/assets/btn-macos.svg" alt="Download for macOS" height="50" /></a>
  &nbsp;
  <a href="https://jameshyojaelee.github.io/pStash/download/#windows"><img src="docs/assets/btn-windows.svg" alt="Download for Windows" height="50" /></a>
  &nbsp;
  <a href="https://jameshyojaelee.github.io/pStash/download/#linux"><img src="docs/assets/btn-linux.svg" alt="Download for Linux" height="50" /></a>
</p>
<p>
  <a href="https://jameshyojaelee.github.io/pStash/"><img src="docs/assets/btn-web.svg" alt="Open the web app" height="44" /></a>
  &nbsp;
  <a href="#cli-and-ai-agents"><img src="docs/assets/btn-cli.svg" alt="CLI &amp; 56-Tool MCP Server" height="44" /></a>
</p>

<a href="https://openscienceinfra.com/pstash/demos">
  <img src="docs/assets/pstash-hero.webp" alt="pStash demo showing plasmid maps, primer design, and cloning" width="100%" />
</a>

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-6D28D9?style=flat-square" alt="MIT License" /></a>
  <a href="https://github.com/jameshyojaelee/pStash/releases/latest"><img src="https://img.shields.io/badge/Desktop-macOS%20%7C%20Windows%20%7C%20Linux-0D9488?style=flat-square" alt="macOS, Windows, and Linux Desktop" /></a>
  <a href="docs/FORMAT_SPEC.md"><img src="https://img.shields.io/badge/Formats-25%2B-4F46E5?style=flat-square" alt="25+ file formats" /></a>
  <a href="https://m8ven.ai/mcp/jameshyojaelee-pstash-nwqdk9?s=readme"><img src="https://m8ven.ai/badge/mcp/jameshyojaelee-pstash-nwqdk9?v=2f085a6ec629d51b4ce8c044812c7359" alt="M8ven Score" /></a>
</p>

<sub><a href="https://openscienceinfra.com/pstash/demos">34 s walkthrough</a> · <a href="https://jameshyojaelee.github.io/pStash/guide/">User guide</a> · <a href="https://openscienceinfra.com/pstash">Website</a></sub>

</div>

## Install

Download for [macOS (.dmg)](https://github.com/jameshyojaelee/pStash/releases/latest/download/pStash-macOS.dmg), [Windows (.exe)](https://github.com/jameshyojaelee/pStash/releases/latest/download/pStash-Windows-Setup.exe), or Linux ([.deb](https://github.com/jameshyojaelee/pStash/releases/latest/download/pStash-Linux-x64.deb), [AppImage](https://github.com/jameshyojaelee/pStash/releases/latest/download/pStash-Linux-x64.AppImage)). The [web app](https://jameshyojaelee.github.io/pStash/) needs no install and works on files locally.

> [!NOTE]
> Desktop builds are unsigned. If macOS blocks the first launch, move `pStash.app` to `/Applications` and run `xattr -cr /Applications/pStash.app`.

## What it does

- Shows circular and linear maps with six-frame translation. Double-click a feature, primer, or cut site to edit it, and export maps as SVG or PNG.
- Designs primers with nearest-neighbor Tm, finds 5' overhangs, and shows mismatches base by base.
- Designs CRISPR knockout guides, ssODN or dsDNA HDR donors with silent PAM-blocking changes, and CBE/ABE base edits.
- Simulates Golden Gate, Gibson, PCR, site-directed mutagenesis, and restriction digests on a virtual gel.
- Checks finished constructs against Sanger `.ab1` traces and Nanopore reads.
- Reads and writes 25+ formats, including SnapGene `.dna`, GenBank, ApE, FASTA, and FASTQ.

| Primer binding and overhangs | HDR donor design |
| :---: | :---: |
| ![Primer hybridization controls and sequence view with 5' overhang and mismatch](docs/screenshots/feature-primers-hybridization.png) | ![HDR donor designer with an asymmetric ssODN and genotyping PCR](docs/screenshots/feature-crispr-hdr.png) |
| **Base editing** | **Plasmid map and virtual gel** |
| ![Base editing view with the protospacer editing window](docs/screenshots/feature-crispr-base-edit.png) | ![Circular plasmid map beside a virtual agarose gel digest](docs/screenshots/feature-digest-gel.png) |

We compare translation, restriction sites, and cloning results with Biopython 1.85, and the current tests show no differences.

## CLI and AI agents

The command-line tool and a 56-tool MCP server for Claude Code, Codex, and Antigravity install from source:

```bash
git clone https://github.com/jameshyojaelee/pStash.git && cd pStash && npm install
npm run build:mcp && npm run build:cli && npm link --workspace=@pstash/cli
pstash install-agent all --vault .
```

The tools run on your machine, but a cloud assistant receives the results it requests. To block network features inside the app, turn on **Settings → General → Strict offline mode**. That setting doesn't stop CLI or MCP processes. See the [agent guide](docs/AGENT_INTEGRATION.md).

## Development

```bash
npm install && npm run dev:web                  # Run the web app locally
npm run typecheck && npm test
npm run build:web
npm run build:mac --workspace=@pstash/desktop   # macOS .app + .dmg
```

Use `build:win` or `build:linux` for the other desktop builds.

## Citation

If you use pStash in your research, please cite it:

> Lee, J. H., & pStash Contributors. *pStash* [Computer software]. Zenodo. https://doi.org/10.5281/zenodo.25663106

This DOI covers all versions. To cite the exact version you used, take its DOI from the [Zenodo page](https://doi.org/10.5281/zenodo.25663106).

## License

[MIT](LICENSE). pStash is part of [Open Science Infra](https://openscienceinfra.com). See also the [changelog](CHANGELOG.md), [file formats](docs/FORMAT_SPEC.md), and [migration guide for SnapGene and Benchling users](docs/MIGRATION_GUIDE.md).

<sub>Product names and file formats belong to their respective owners. pStash is an independent project.</sub>
