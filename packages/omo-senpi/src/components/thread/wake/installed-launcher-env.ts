/**
 * omo#15673: the installed omo binary (the file `omo update` replaces), exported by omo-native's compiled entry to the
 * engine it runs and read by the operator host's ensure. A path, never a version, so it stays right across updates.
 */
export const INSTALLED_LAUNCHER_ENV = "OMO_INSTALLED_LAUNCHER"
