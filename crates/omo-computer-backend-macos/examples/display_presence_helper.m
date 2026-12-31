// Only for row 13. As in hung_presence_helper.m, observe the shipped helper at its
// reply, after the transaction flush. Its single lease bit cannot prove both borders.
#import <AppKit/AppKit.h>
#import <QuartzCore/QuartzCore.h>

static size_t Observe(const void *, size_t, size_t, FILE *);
#define fwrite Observe
#define main ShippedMain
#include "../native/omo-computer-presence-helper.m"
#undef main
#undef fwrite

static size_t Observe(const void *bytes, size_t size, size_t count, FILE *to) {
  if (to == stdout) {
    NSMutableDictionary *borders = [NSMutableDictionary dictionary];
    for (NSNumber *display in gOverlays) {
      Overlay *o = gOverlays[display];
      BOOL visible = o.panel.isVisible && !o.lease.hidden && o.lease.superlayer != nil &&
                     o.lease.borderWidth > 0 && o.lease.borderColor && CGColorGetAlpha(o.lease.borderColor) > 0 &&
                     o.lease.opacity > 0 && o.panel.alphaValue > 0 &&
                     CGRectEqualToRect(o.lease.frame, o.panel.contentView.bounds);
      borders[display.stringValue] = @(visible);
    }
    static NSDictionary *previous;
    if (![previous isEqual:borders]) {
      previous = borders;
      NSDictionary *record = @{@"at": @(NSProcessInfo.processInfo.systemUptime * 1000), @"borders": borders};
      NSData *line = [NSJSONSerialization dataWithJSONObject:record options:0 error:nil];
      const char *path = getenv("MACQA_BORDERS");
      if (!path || !line) exit(3);
      FILE *log = fopen(path, "a");
      if (!log) exit(3);
      fwrite(line.bytes, 1, line.length, log);
      fputc('\n', log);
      fclose(log);
    }
  }
  return fwrite(bytes, size, count, to);
}

int main(void) { return ShippedMain(); }
