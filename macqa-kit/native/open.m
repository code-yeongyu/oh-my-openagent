// A separate background application for each apps.get in row 14. The kit creates
// the bundles together and removes their directory when observation is over.
#import <AppKit/AppKit.h>
#include <unistd.h>

static NSString *logPath;

static void Record(const char *what) {
  double ms = NSProcessInfo.processInfo.systemUptime * 1000;
  FILE *file = fopen(logPath.fileSystemRepresentation, "a");
  if (!file) exit(2);
  fprintf(file, "%s %d 0 %.6f %d\n", what, getpid(), ms, getpid());
  fclose(file);
}

@interface Fixture : NSObject <NSApplicationDelegate>
@property(nonatomic, strong) NSWindow *window;
@end

@implementation Fixture
- (void)applicationDidBecomeActive:(NSNotification *)note { Record("active"); }

- (void)applicationDidFinishLaunching:(NSNotification *)note {
  self.window = [[NSWindow alloc] initWithContentRect:NSMakeRect(40, 40, 300, 180)
                                          styleMask:NSWindowStyleMaskTitled
                                            backing:NSBackingStoreBuffered defer:NO];
  self.window.title = @"Mac QA";
  [self.window orderFront:nil];
  if (self.window.isVisible) Record("window");
  [NSTimer scheduledTimerWithTimeInterval:0.1 repeats:YES block:^(NSTimer *timer) {
    if (![NSFileManager.defaultManager fileExistsAtPath:logPath]) exit(0);
  }];
}
@end

int main(void) {
  @autoreleasepool {
    NSString *dir = NSBundle.mainBundle.bundlePath.stringByDeletingLastPathComponent;
    logPath = [dir stringByAppendingPathComponent:@"events"];
    Record("launch");
    [NSApplication sharedApplication];
    static Fixture *app;
    app = [Fixture new];
    NSApp.delegate = app;
    [NSApp run];
  }
  return 0;
}
