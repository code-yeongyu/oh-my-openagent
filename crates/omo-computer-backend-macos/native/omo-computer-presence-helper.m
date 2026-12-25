// omo-computer-presence-helper: the agent's overlay on macOS. One transparent panel per display
// holds the session's mark and, during a foreground lease, a border and the stop hint. One JSON
// request line on stdin; one JSON reply line on stdout, written after the change was flushed to
// the window server. A bad request, a changed display layout or EOF on stdin ends the helper, so
// the overlay never outlives the engine.
//
// Build (macOS 14 or later):
//   clang -fobjc-arc -O2 -mmacosx-version-min=14.0 -framework AppKit -framework QuartzCore \
//     crates/omo-computer-backend-macos/native/omo-computer-presence-helper.m \
//     -o target/<profile>/omo-computer-presence-helper

#import <AppKit/AppKit.h>
#import <QuartzCore/QuartzCore.h>
#include <unistd.h>

// The mark keeps one layer tree per panel and only its position moves, so a sample costs no
// drawing. Layer coordinates have their origin at the bottom left; samples come from the top left.
@interface Overlay : NSObject
@property(nonatomic, strong) NSPanel *panel;
@property(nonatomic, strong) CALayer *mark;
@property(nonatomic, strong) CAShapeLayer *arrow;
@property(nonatomic, strong) CATextLayer *badge;
@property(nonatomic, strong) CALayer *lease;
@end
@implementation Overlay
@end

static NSMutableDictionary<NSNumber *, Overlay *> *gOverlays;
static NSArray<NSString *> *gBadges;

static void Refuse(const char *why) {
  fprintf(stderr, "omo-computer-presence-helper: %s\n", why);
  exit(2);
}

static NSColor *Colour(NSString *hex) {
  unsigned value = 0;
  NSScanner *scanner = [NSScanner scannerWithString:[hex substringFromIndex:1]];
  if (hex.length != 7 || ![scanner scanHexInt:&value] || !scanner.isAtEnd) Refuse("bad colour");
  return [NSColor colorWithSRGBRed:((value >> 16) & 255) / 255.0
                             green:((value >> 8) & 255) / 255.0
                              blue:(value & 255) / 255.0
                             alpha:1];
}

static NSString *Hex(CGColorRef colour) {
  NSColor *c = [[NSColor colorWithCGColor:colour] colorUsingColorSpace:NSColorSpace.sRGBColorSpace];
  return [NSString stringWithFormat:@"#%02lx%02lx%02lx", lround(c.redComponent * 255),
                                    lround(c.greenComponent * 255), lround(c.blueComponent * 255)];
}

// The look's path is absolute M/L pairs closed by Z; its hotspot becomes the layer's origin.
static CGPathRef CopyArrowPath(NSDictionary *look) {
  NSScanner *scanner = [NSScanner scannerWithString:look[@"path"]];
  double left = [look[@"hotspot"][0] doubleValue], top = [look[@"hotspot"][1] doubleValue];
  CGMutablePathRef path = CGPathCreateMutable();
  while (![scanner scanString:@"Z" intoString:NULL]) {
    BOOL first = CGPathIsEmpty(path);
    double x = 0, y = 0;
    if (![scanner scanString:first ? @"M" : @"L" intoString:NULL] || ![scanner scanDouble:&x] ||
        ![scanner scanDouble:&y])
      Refuse("bad arrow path");
    if (first) CGPathMoveToPoint(path, NULL, x - left, top - y);
    else CGPathAddLineToPoint(path, NULL, x - left, top - y);
  }
  CGPathCloseSubpath(path);
  return path;
}

static CATextLayer *Label(NSString *text, CGFloat scale) {
  NSFont *font = [NSFont boldSystemFontOfSize:12];
  CATextLayer *label = [CATextLayer layer];
  label.font = (__bridge CFTypeRef)font;
  label.fontSize = font.pointSize;
  label.contentsScale = scale;
  label.alignmentMode = kCAAlignmentCenter;
  label.foregroundColor = NSColor.whiteColor.CGColor;
  label.backgroundColor = NSColor.blackColor.CGColor;
  label.cornerRadius = 4;
  label.anchorPoint = CGPointMake(0, 1);
  label.string = text;
  NSSize size = [text sizeWithAttributes:@{NSFontAttributeName : font}];
  label.bounds = CGRectMake(0, 0, ceil(size.width) + 12, ceil(size.height) + 2);
  return label;
}

static NSPanel *Panel(NSScreen *screen) {
  NSPanel *panel =
      [[NSPanel alloc] initWithContentRect:screen.frame
                                 styleMask:NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel
                                   backing:NSBackingStoreBuffered
                                     defer:NO];
  panel.opaque = NO;
  panel.hasShadow = NO;
  panel.backgroundColor = NSColor.clearColor;
  panel.ignoresMouseEvents = YES;
  panel.hidesOnDeactivate = NO;
  panel.releasedWhenClosed = NO;
  panel.level = NSScreenSaverWindowLevel;
  panel.animationBehavior = NSWindowAnimationBehaviorNone;
  panel.collectionBehavior = NSWindowCollectionBehaviorCanJoinAllSpaces | NSWindowCollectionBehaviorTransient |
                             NSWindowCollectionBehaviorFullScreenAuxiliary | NSWindowCollectionBehaviorIgnoresCycle;
  return panel;
}

static Overlay *Cover(NSScreen *screen, NSDictionary *request) {
  NSDictionary *look = request[@"look"];
  NSColor *ink = Colour(request[@"colour"]);
  CGFloat scale = screen.backingScaleFactor;
  Overlay *overlay = [Overlay new];
  overlay.panel = Panel(screen);
  CALayer *root = [CALayer layer];
  root.frame = overlay.panel.contentView.bounds;
  NSView *view = overlay.panel.contentView;
  view.layer = root;
  view.wantsLayer = YES;

  overlay.lease = [CALayer layer];
  overlay.lease.frame = root.bounds;
  overlay.lease.borderColor = ink.CGColor;
  overlay.lease.borderWidth = 3;
  overlay.lease.hidden = YES;
  CATextLayer *hint = Label([NSString stringWithFormat:@"Agent in control. Stop: %@", request[@"stop"]], scale);
  hint.position = CGPointMake(8, root.bounds.size.height - 8);
  [overlay.lease addSublayer:hint];
  [root addSublayer:overlay.lease];

  overlay.mark = [CALayer layer];
  overlay.mark.hidden = YES;
  CGFloat radius = [look[@"halo"][@"radiusPt"] doubleValue];
  CAShapeLayer *halo = [CAShapeLayer layer];
  CGPathRef circle = CGPathCreateWithEllipseInRect(CGRectMake(-radius, -radius, 2 * radius, 2 * radius), NULL);
  halo.path = circle;
  CGPathRelease(circle);
  halo.fillColor = ink.CGColor;
  halo.opacity = [look[@"halo"][@"opacity"] floatValue];
  [overlay.mark addSublayer:halo];
  overlay.arrow = [CAShapeLayer layer];
  CGPathRef path = CopyArrowPath(look[@"arrow"]);
  overlay.arrow.path = path;
  CGPathRelease(path);
  overlay.arrow.contentsScale = scale;
  overlay.arrow.fillColor = ink.CGColor;
  NSColor *stroke = Colour(look[@"arrow"][@"stroke"]);
  overlay.arrow.strokeColor = stroke.CGColor;
  overlay.arrow.lineWidth = [look[@"arrow"][@"strokeWidth"] doubleValue];
  [overlay.mark addSublayer:overlay.arrow];
  [root addSublayer:overlay.mark];
  [overlay.panel orderFrontRegardless];
  return overlay;
}

static void Start(NSDictionary *request) {
  NSDictionary *look = request[@"look"];
  if (gOverlays != nil || [look[@"v"] integerValue] != 2) Refuse("bad start");
  gBadges = look[@"badges"];
  gOverlays = [NSMutableDictionary dictionary];
  for (NSScreen *screen in NSScreen.screens)
    gOverlays[screen.deviceDescription[@"NSScreenNumber"]] = Cover(screen, request);
}

static void Draw(NSDictionary *request) {
  Overlay *target = gOverlays[request[@"display"]];
  NSString *action = request[@"action"];
  if (target == nil || ![gBadges containsObject:action]) Refuse("bad sample");
  for (Overlay *overlay in gOverlays.allValues) overlay.mark.hidden = overlay != target;
  CGFloat scale = target.panel.backingScaleFactor;
  CGFloat height = target.panel.frame.size.height;
  target.mark.position =
      CGPointMake([request[@"x"] doubleValue] / scale, height - [request[@"y"] doubleValue] / scale);
  if (![target.badge.string isEqual:action]) {
    [target.badge removeFromSuperlayer];
    target.badge = Label(action, scale);
    target.badge.position = CGPointMake(20, -16);
    [target.mark addSublayer:target.badge];
  }
}

static void Lease(NSDictionary *request) {
  for (Overlay *overlay in gOverlays.allValues) overlay.lease.hidden = ![request[@"active"] boolValue];
}

// Read from the panel and the application, not from what Panel() asked for. Each fact is a BOOL
// variable because a boxed C comparison is an int, which JSON writes as 1 instead of true.
static NSDictionary *Facts(NSNumber *display, NSPanel *panel) {
  NSWindowCollectionBehavior spaces = panel.collectionBehavior;
  BOOL passive = (panel.styleMask & NSWindowStyleMaskNonactivatingPanel) != 0 && !panel.canBecomeKeyWindow &&
                 !panel.canBecomeMainWindow && !NSApp.active;
  BOOL allSpaces = (spaces & NSWindowCollectionBehaviorCanJoinAllSpaces) != 0;
  BOOL transient = (spaces & NSWindowCollectionBehaviorTransient) != 0;
  BOOL visible = panel.isVisible && panel.alphaValue == 1;
  CGFloat scale = panel.backingScaleFactor;
  return @{
    @"display" : display,
    @"window" : @(panel.windowNumber),
    @"width" : @(panel.frame.size.width * scale),
    @"height" : @(panel.frame.size.height * scale),
    @"nonactivating" : @(passive),
    @"ignores_mouse" : @(panel.ignoresMouseEvents),
    @"all_spaces" : @(allSpaces),
    @"transient" : @(transient),
    @"visible" : @(visible),
  };
}

static void Acknowledge(NSNumber *seq) {
  NSMutableArray *panels = [NSMutableArray array];
  id mark = NSNull.null;
  BOOL leased = NO;
  for (NSNumber *display in gOverlays) {
    Overlay *overlay = gOverlays[display];
    [panels addObject:Facts(display, overlay.panel)];
    leased = !overlay.lease.hidden;
    if (overlay.mark.hidden) continue;
    CGFloat scale = overlay.panel.backingScaleFactor;
    CGPoint tip = overlay.mark.position;
    mark = @{
      @"display" : display,
      @"x" : @(tip.x * scale),
      @"y" : @((overlay.panel.frame.size.height - tip.y) * scale),
      @"colour" : Hex(overlay.arrow.fillColor),
    };
  }
  NSDictionary *reply = @{
    @"seq" : seq,
    @"pid" : @(NSProcessInfo.processInfo.processIdentifier),
    @"time_ms" : @((uint64_t)(NSProcessInfo.processInfo.systemUptime * 1000)),
    @"lease" : @(leased),
    @"mark" : mark,
    @"panels" : panels,
  };
  NSData *line = [NSJSONSerialization dataWithJSONObject:reply options:0 error:nil];
  fwrite(line.bytes, 1, line.length, stdout);
  fputc('\n', stdout);
  if (fflush(stdout) != 0) Refuse("lost pipe");
}

static void CheckLayout(void) {
  NSArray<NSScreen *> *screens = NSScreen.screens;
  if (screens.count != gOverlays.count || screens.count == 0) Refuse("displays changed");
  for (NSScreen *screen in screens) {
    Overlay *overlay = gOverlays[screen.deviceDescription[@"NSScreenNumber"]];
    if (overlay == nil || !NSEqualRects(overlay.panel.frame, screen.frame)) Refuse("displays changed");
  }
}

static void Answer(NSDictionary *request) {
  NSString *op = request[@"op"];
  [CATransaction begin];
  [CATransaction setDisableActions:YES];
  if ([op isEqual:@"start"]) Start(request);
  else if ([op isEqual:@"draw"]) Draw(request);
  else if ([op isEqual:@"lease"]) Lease(request);
  else Refuse("unknown request");
  [CATransaction commit];
  [CATransaction flush];
  CheckLayout();
  Acknowledge(request[@"seq"]);
}

int main(void) {
  @autoreleasepool {
    [NSApplication sharedApplication];
    // Prohibited, not Accessory: macOS 27 brings a starting accessory application to the front when
    // its parent is the user's front application, and that takes the keyboard from the user.
    [NSApp setActivationPolicy:NSApplicationActivationPolicyProhibited];
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INTERACTIVE, 0), ^{
      char *line = NULL;
      size_t capacity = 0;
      while (getline(&line, &capacity, stdin) > 0) {
        @autoreleasepool {
          NSData *data = [NSData dataWithBytes:line length:strlen(line)];
          NSDictionary *request = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
          if (![request isKindOfClass:[NSDictionary class]]) Refuse("not a request");
          // Not dispatch_sync: a request that hangs must not keep this thread from the end of the pipe.
          dispatch_async(dispatch_get_main_queue(), ^{
            Answer(request);
          });
        }
      }
      // The engine is gone. What it asked for is still answered, but a request that hangs does not
      // keep the overlay on the screen. _exit, because an exit handler could wait for that request.
      dispatch_semaphore_t answered = dispatch_semaphore_create(0);
      dispatch_async(dispatch_get_main_queue(), ^{
        dispatch_semaphore_signal(answered);
      });
      dispatch_semaphore_wait(answered, dispatch_time(DISPATCH_TIME_NOW, 500 * NSEC_PER_MSEC));
      _exit(0);
    });
    [NSApp run];
  }
  return 0;
}
