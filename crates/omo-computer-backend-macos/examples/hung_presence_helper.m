// The shipped overlay helper with one difference: its main thread hangs in the first reply that shows a lease,
// after the border is on the screen. For the check that the helper goes when its engine is killed meanwhile.
// It is built from the shipped source, so the shipped helper carries no switch for this. Never ship it.
//
//   clang <the flags in the helper's header> examples/hung_presence_helper.m -o <a directory of its own>/omo-computer-presence-helper
//
// Beside itself it writes `<its path>.hung` with its process id at the moment it hangs.

#include <stdio.h>
#include <string.h>
#include <unistd.h>

static const char *gSelf;

static size_t HangingWrite(const void *bytes, size_t size, size_t count, FILE *to) {
  static const char leased[] = "\"lease\":true";
  if (to == stdout && memmem(bytes, size * count, leased, sizeof leased - 1) != NULL) {
    char path[4096];
    snprintf(path, sizeof path, "%s.hung", gSelf);
    FILE *note = fopen(path, "w");
    if (note != NULL) {
      fprintf(note, "%d\n", getpid());
      fclose(note);
    }
    for (;;) sleep(60);
  }
  return fwrite(bytes, size, count, to);
}

#define fwrite HangingWrite
#define main ShippedMain
#include "../native/omo-computer-presence-helper.m"
#undef main

int main(int count, char **args) {
  gSelf = args[0];
  return ShippedMain();
}
