// These allows belong only in the guarded seat-owned project settings file. The existing
// Grok sandbox keeps write access inside that seat's worktree, start folder and git metadata.
export const GROK_OWN_GIT_ALLOW = ['Bash(git *)'] as const;
// Deny bare/path-qualified git and pushes behind global git options. Native deny rules win
// over project allows, remembered approvals and bypass mode.
export const GROK_GIT_PUSH_DENY = ['Bash(git push*)', 'Bash(git -* push*)', 'Bash(*/git push*)', 'Bash(*/git -* push*)'] as const;
