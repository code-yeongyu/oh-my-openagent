// The hook scripts and the sync mirror they embed are large, so GitMemoryRepo must not import them: every bundle
// that reads memory (the SDK runtimes, the reflection lock) would carry them. A process that writes memory registers
// the migration once; every repository it opens then migrates stale omo hooks before each commit (#12221).
type MemoryHookMigration = (repoDir: string) => void

let registered: MemoryHookMigration | undefined

export function useMemoryHookMigration(migrate: MemoryHookMigration): () => void {
  registered = migrate
  return () => {
    if (registered === migrate) registered = undefined
  }
}

export function migrateRegisteredMemoryHooks(repoDir: string): void {
  registered?.(repoDir)
}
