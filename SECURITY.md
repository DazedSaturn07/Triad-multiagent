# Security

Use GitHub’s private vulnerability reporting feature, or contact the repository maintainers privately if the feature is unavailable. Include the affected version, steps to reproduce, and the expected impact. Keep credentials, provider authorization URLs and codes, personal account details, and private repository data out of the report.

Triad runs provider CLIs under your operating system account. The provider enforces its own permission mode and handles its credentials. Use an OS-level sandbox for untrusted workspaces or scripts.

Triad's own Git processes disable hooks, filesystem-monitor helpers, external diff tools, signing, and network protocols. Git can still use locally configured filters and merge drivers. Triad checks changed paths and requires explicit approval for its integration into the target branch.
