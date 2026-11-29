/**
 * The uid a principal or a `cli:<uid>` sender of this process is keyed by: the process's own uid, or 0 on a platform
 * without uids. Windows has none: `os.userInfo().uid` is -1 there, which no principal accepts (the security design
 * keys a person and a script by a uid >= 0), and Node reports uid 0 for every file's owner, so 0 is the value the rest
 * of the process already sees for this user.
 */
export const processUid = (): number => process.getuid?.() ?? 0
