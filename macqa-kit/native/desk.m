// What the kit asks of the desktop, apart from the engine.
//
// desk json              one line: front application and window, Spaces showing, displays, console, lock and permissions
// desk front | order     as text, for the model runs
// desk text <app>        the first text area of an application
// desk state <app>       console, lock, and what accessibility calls the application's first window
// desk focused <pid>     the application's focused element
// desk locks <dir>       how many files in it another process keeps locked
// desk chord             presses Control+Option+Command+Escape
//
// clang -fobjc-arc -framework AppKit -framework ApplicationServices -framework Carbon -framework IOKit desk.m -o desk

#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <Carbon/Carbon.h>
#import <IOKit/hidsystem/IOHIDLib.h>
#include <dlfcn.h>
#include <sys/file.h>

static id Read(AXUIElementRef element, CFStringRef name) {
  CFTypeRef value = NULL;
  if (AXUIElementCopyAttributeValue(element, name, &value) != kAXErrorSuccess) return nil;
  return CFBridgingRelease(value);
}

static void Print(id object) {
  NSData *line = [NSJSONSerialization dataWithJSONObject:object options:NSJSONWritingSortedKeys error:nil];
  fwrite(line.bytes, 1, line.length, stdout);
  putchar('\n');
}

static NSArray *OnScreen(void) {
  CGWindowListOption which = kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements;
  NSArray *all = CFBridgingRelease(CGWindowListCopyWindowInfo(which, kCGNullWindowID));
  return [all filteredArrayUsingPredicate:[NSPredicate predicateWithFormat:@"kCGWindowLayer == 0"]];
}

// The Space each display shows. No public call says so; the engine reads it the same way.
static NSArray *Spaces(void) {
  void *skylight = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY);
  int (*connection)(void) = skylight ? dlsym(skylight, "SLSMainConnectionID") : NULL;
  CFArrayRef (*copy)(int) = skylight ? dlsym(skylight, "SLSCopyManagedDisplaySpaces") : NULL;
  if (connection == NULL || copy == NULL) return @[];
  NSMutableArray *shown = [NSMutableArray array];
  for (NSDictionary *display in CFBridgingRelease(copy(connection())))
    [shown addObject:display[@"Current Space"][@"id64"] ?: @0];
  return shown;
}

static NSArray *Displays(void) {
  NSMutableArray *displays = [NSMutableArray array];
  for (NSScreen *screen in NSScreen.screens)
    [displays addObject:[NSString stringWithFormat:@"%.0fx%.0f@%.0f", screen.frame.size.width, screen.frame.size.height,
                                                   screen.backingScaleFactor]];
  return displays;
}

static NSDictionary *Session(void) { return CFBridgingRelease(CGSessionCopyCurrentDictionary()) ?: @{}; }

static NSString *Front(void) { return NSWorkspace.sharedWorkspace.frontmostApplication.localizedName ?: @"-"; }

static NSRunningApplication *Named(NSString *name) {
  for (NSRunningApplication *app in NSWorkspace.sharedWorkspace.runningApplications)
    if ([app.localizedName isEqual:name]) return app;
  return nil;
}

static NSArray *Windows(NSRunningApplication *app) {
  AXUIElementRef element = AXUIElementCreateApplication(app.processIdentifier);
  NSArray *windows = Read(element, kAXWindowsAttribute);
  CFRelease(element);
  return windows;
}

// What accessibility sees of the Finder's windows beside what the window server lists. A session can hold every
// permission and still get none, and then nothing here can be measured.
static NSDictionary *FinderWindows(void) {
  pid_t pid = Named(@"Finder").processIdentifier;
  AXUIElementRef element = AXUIElementCreateApplication(pid);
  CFTypeRef value = NULL;
  AXError error = AXUIElementCopyAttributeValue(element, kAXWindowsAttribute, &value);
  CFRelease(element);
  NSUInteger seen = 0;
  // A broken login session answers the application itself in place of each window: that is not a window.
  if (error == kAXErrorSuccess)
    for (id one in (NSArray *)CFBridgingRelease(value)) seen += [Read((__bridge AXUIElementRef)one, kAXRoleAttribute) isEqual:(id)kAXWindowRole];
  int listed = 0;
  for (NSDictionary *one in OnScreen()) listed += [one[@"kCGWindowOwnerPID"] intValue] == pid;
  return @{@"seen" : @(seen), @"listed" : @(listed), @"error" : @(error)};
}

static NSString *TextIn(AXUIElementRef element, int depth) {
  if (depth > 8) return nil;
  if ([Read(element, kAXRoleAttribute) isEqual:@"AXTextArea"]) return Read(element, kAXValueAttribute) ?: @"";
  for (id child in (NSArray *)Read(element, kAXChildrenAttribute)) {
    NSString *text = TextIn((__bridge AXUIElementRef)child, depth + 1);
    if (text != nil) return text;
  }
  return nil;
}

static void PrintJson(void) {
  pid_t front = NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier;
  id window = NSNull.null;
  for (NSDictionary *one in OnScreen())
    if ([one[@"kCGWindowOwnerPID"] intValue] == front) {
      window = one[@"kCGWindowNumber"];
      break;
    }
  NSDictionary *session = Session();
  BOOL listen = IOHIDCheckAccess(kIOHIDRequestTypeListenEvent) == kIOHIDAccessTypeGranted;
  Print(@{
    @"front" : Front(),
    @"window" : window,
    @"spaces" : Spaces(),
    @"displays" : Displays(),
    @"console" : @([session[@"kCGSSessionOnConsoleKey"] boolValue]),
    @"locked" : @([session[@"CGSSessionScreenIsLocked"] boolValue]),
    @"accessibility" : @((BOOL)AXIsProcessTrusted()),
    @"listen" : @(listen),
    @"finder" : FinderWindows(),
    @"screen" : @((BOOL)CGPreflightScreenCaptureAccess()),
    @"secureInput" : @((BOOL)IsSecureEventInputEnabled()),
  });
}

static void PrintFocused(pid_t pid) {
  AXUIElementRef app = AXUIElementCreateApplication(pid);
  id element = Read(app, kAXFocusedUIElementAttribute);
  CFRelease(app);
  id (^text)(CFStringRef) = ^id(CFStringRef name) {
    id value = element == nil ? nil : Read((__bridge AXUIElementRef)element, name);
    return [value isKindOfClass:NSString.class] ? value : NSNull.null;
  };
  Print(@{
    @"role" : text(kAXRoleAttribute),
    @"title" : text(kAXTitleAttribute),
    @"description" : text(kAXDescriptionAttribute),
    @"value" : text(kAXValueAttribute),
  });
}

static void PrintLocks(NSString *dir) {
  int locked = 0;
  for (NSString *name in [NSFileManager.defaultManager contentsOfDirectoryAtPath:dir error:nil]) {
    int file = open([dir stringByAppendingPathComponent:name].fileSystemRepresentation, O_RDONLY);
    if (file < 0) continue;
    if (flock(file, LOCK_EX | LOCK_NB) != 0) locked += 1;
    close(file);
  }
  printf("%d\n", locked);
}

static void PressChord(void) {
  CGEventSourceRef source = CGEventSourceCreate(kCGEventSourceStateHIDSystemState);
  const CGKeyCode modifiers[] = {59, 58, 55};
  const CGEventFlags flags[] = {kCGEventFlagMaskControl, kCGEventFlagMaskAlternate, kCGEventFlagMaskCommand};
  __block CGEventFlags held = 0;
  void (^press)(CGKeyCode, bool) = ^(CGKeyCode key, bool down) {
    CGEventRef event = CGEventCreateKeyboardEvent(source, key, down);
    CGEventSetFlags(event, held);
    CGEventPost(kCGSessionEventTap, event);
    CFRelease(event);
    usleep(20000);
  };
  for (int i = 0; i < 3; i++) {
    held |= flags[i];
    press(modifiers[i], true);
  }
  press(53, true);
  press(53, false);
  for (int i = 2; i >= 0; i--) {
    held &= ~flags[i];
    press(modifiers[i], false);
  }
  CFRelease(source);
  puts("pressed");
}

int main(int count, char **args) {
  @autoreleasepool {
    NSString *what = count > 1 ? @(args[1]) : @"";
    NSString *of = count > 2 ? @(args[2]) : @"";
    if ([what isEqual:@"json"]) PrintJson();
    else if ([what isEqual:@"front"]) puts(Front().UTF8String);
    else if ([what isEqual:@"order"]) puts([[OnScreen() valueForKey:@"kCGWindowOwnerName"] componentsJoinedByString:@">"].UTF8String);
    else if ([what isEqual:@"focused"]) PrintFocused(of.intValue);
    else if ([what isEqual:@"locks"]) PrintLocks(of);
    else if ([what isEqual:@"chord"]) PressChord();
    else if ([what isEqual:@"state"]) {
      id window = [Windows(Named(of)) firstObject];
      NSString *role = window == nil ? @"none" : Read((__bridge AXUIElementRef)window, kAXRoleAttribute) ?: @"unread";
      printf("console %d locked %d windows %s\n", [Session()[@"kCGSSessionOnConsoleKey"] boolValue],
             [Session()[@"CGSSessionScreenIsLocked"] boolValue], role.UTF8String);
    } else if ([what isEqual:@"text"]) {
      for (id window in Windows(Named(of))) {
        NSString *text = TextIn((__bridge AXUIElementRef)window, 0);
        if (text != nil) {
          fputs(text.UTF8String, stdout);
          return 0;
        }
      }
      fputs("NO WINDOW", stdout);
      return 3;
    } else {
      fputs("usage: desk json|front|order|text|state|focused|locks|chord\n", stderr);
      return 2;
    }
  }
  return 0;
}
