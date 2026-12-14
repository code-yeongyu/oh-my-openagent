// senpi's private-descriptor capture behind the deferred table's restore (#12057). Import order is the point: the
// restore module evaluates first and puts the launcher's table back on process.env, then senpi's capture evaluates and
// removes it, both inside one synchronous module evaluation, so no other code runs while the table is in the env.

import "./privateFdsRestore"

export { takeInheritedPrivateChannel } from "#senpi-private-fds"
