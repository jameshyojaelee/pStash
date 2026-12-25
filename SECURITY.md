# Security Policy

## Supported Versions

Security fixes are provided for the latest minor release line of pStash.

| Version | Supported |
| :--- | :--- |
| `0.2.x` (latest) | Yes |
| `< 0.2.0` | No |

## Reporting a Vulnerability

Please report suspected security vulnerabilities privately rather than opening a public GitHub issue.

1. **Preferred channel:** Submit a private report through GitHub Security Advisories at:
   `https://github.com/jameshyojaelee/pStash/security/advisories/new`
2. **Direct maintainer contact:** If you cannot use GitHub Security Advisories, contact the repository maintainer via the contact information listed on the GitHub profile `https://github.com/jameshyojaelee` with the subject prefix `[pStash Security]`.

Please include:
- A clear description of the vulnerability and its potential impact.
- Minimal steps to reproduce (or a sanitized proof-of-concept file/command).
- Affected pStash version, operating system, and build/installer type.

## Scope

In-scope components include:
- Desktop and mobile Tauri host security boundaries (IPC permissions, Strict Offline Mode enforcement, OSI Vault path confinement, and Google Drive / local-file export confinement).
- Core sequence, chromatogram, and plasmid parsers (`.dna`, `.gb`, `.gbk`, `.fasta`, `.ab1`, `.scf`, `.sbol`, `.pstash.json`).
- OSI Handoff v2 envelope canonicalization and XML-AST SVG / embedded PNG/JPEG firewalls.
- The local `pstash-mcp` stdio/HTTP server and loopback sync bridge.

Out of scope:
- Issues originating solely in user-configured external AI providers or third-party APIs.
- Attacks requiring prior local code execution or compromise of the host operating system outside pStash's security boundary.

## Response Targets

- **Acknowledgment:** Within 72 hours of receiving a report.
- **Initial triage and severity assessment:** Within 7 days.
- **Remediation and coordinated disclosure:** Target 30 to 90 days depending on severity and complexity. We will coordinate disclosure timing with the reporter and credit reporters who wish to be acknowledged.
