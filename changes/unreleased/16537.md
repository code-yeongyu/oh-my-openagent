### Fixed

- The multimodal-looker's last fallback, the installer's last-resort model and the explore model chosen for OpenCode Zen-only or Copilot-only setups no longer point at `gpt-5-nano` / `gpt-5-mini`, which OpenAI retires on 2026-12-11; they now use `gpt-6-luna` (`opencode/gpt-6-luna`, `github-copilot/gpt-6-luna`)
