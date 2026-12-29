// The test process of the cursor-glide leg: streams every refresh of the main display with NO window
// filtered out and prints one JSON line per sample. It keeps no opinion: the judge gets positions.
//   presence-observer <#rrggbb>...
// The first frame prints the display's refresh rate and the pixels (y * width + x) of every colour.
// A colour number on stdin then selects the colour of all later samples; EOF ends the process.
// "fresh" is false when the display had not changed since the previous sample.
//
// Build: clang -fobjc-arc -O2 -mmacosx-version-min=14.0 -framework Foundation -framework CoreGraphics
//   -framework AppKit -framework CoreMedia -framework CoreVideo -framework ScreenCaptureKit
//   presence-observer.m

#import <AppKit/AppKit.h>
#import <CoreMedia/CoreMedia.h>
#import <CoreVideo/CoreVideo.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <stdatomic.h>

static const int kTolerance = 40;  // Per channel, the same as examples/presence_glide.rs.
enum { kMaxColours = 8 };
static unsigned gColours[kMaxColours][3];
static char **gNames;
static int gCount;
static double gRefresh;
static atomic_int gChosen = -1;

static void PrintInk(const uint8_t *base, size_t stride, size_t width, size_t height, const unsigned *ink) {
  const char *comma = "";
  putchar('[');
  for (size_t y = 0; y < height; y++) {
    const uint8_t *row = base + y * stride;
    for (size_t x = 0; x < width; x++) {
      const uint8_t *p = row + 4 * x;  // BGRA
      if (abs(p[2] - (int)ink[0]) > kTolerance || abs(p[1] - (int)ink[1]) > kTolerance ||
          abs(p[0] - (int)ink[2]) > kTolerance)
        continue;
      printf("%s%zu", comma, y * width + x);
      comma = ",";
    }
  }
  putchar(']');
}

@interface Observer : NSObject <SCStreamOutput, SCStreamDelegate>
@property(nonatomic) BOOL began;
@end
@implementation Observer
- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error {
  fprintf(stderr, "presence-observer: stream stopped: %s\n", error.localizedDescription.UTF8String);
  exit(1);
}

- (void)stream:(SCStream *)stream didOutputSampleBuffer:(CMSampleBufferRef)buffer ofType:(SCStreamOutputType)type {
  if (type != SCStreamOutputTypeScreen || !CMSampleBufferIsValid(buffer)) return;
  CMTime stamp = CMSampleBufferGetPresentationTimeStamp(buffer);
  if (!CMTIME_IS_NUMERIC(stamp)) return;
  int chosen = atomic_load(&gChosen);
  if (self.began && chosen < 0) return;
  uint64_t at = (uint64_t)(CMTimeGetSeconds(stamp) * 1000);
  CVImageBufferRef image = CMSampleBufferGetImageBuffer(buffer);
  if (image == NULL) {
    if (!self.began) return;
    printf("{\"t_ms\":%llu,\"fresh\":false}\n", (unsigned long long)at);
    fflush(stdout);
    return;
  }
  CVPixelBufferLockBaseAddress(image, kCVPixelBufferLock_ReadOnly);
  const uint8_t *base = CVPixelBufferGetBaseAddress(image);
  size_t stride = CVPixelBufferGetBytesPerRow(image);
  size_t width = CVPixelBufferGetWidth(image), height = CVPixelBufferGetHeight(image);
  if (self.began) {
    printf("{\"t_ms\":%llu,\"fresh\":true,\"ink\":", (unsigned long long)at);
    PrintInk(base, stride, width, height, gColours[chosen]);
  } else {
    printf("{\"t_ms\":%llu,\"refresh_hz\":%.2f,\"width\":%zu,\"palette\":{", (unsigned long long)at, gRefresh, width);
    for (int i = 0; i < gCount; i++) {
      printf("%s\"%s\":", i == 0 ? "" : ",", gNames[i]);
      PrintInk(base, stride, width, height, gColours[i]);
    }
    putchar('}');
    self.began = YES;
  }
  CVPixelBufferUnlockBaseAddress(image, kCVPixelBufferLock_ReadOnly);
  printf("}\n");
  fflush(stdout);
}
@end

// The mode's own rate, which built-in panels leave at 0; the screen object then knows it.
static double RefreshRate(void) {
  CGDisplayModeRef mode = CGDisplayCopyDisplayMode(CGMainDisplayID());
  double rate = mode == NULL ? 0 : CGDisplayModeGetRefreshRate(mode);
  if (mode != NULL) CGDisplayModeRelease(mode);
  return rate > 0 ? rate : (double)NSScreen.screens.firstObject.maximumFramesPerSecond;
}

// Held for the process lifetime: the stream does not own its delegate.
static Observer *gObserver;
static SCStream *gStream;

int main(int argc, char **argv) {
  @autoreleasepool {
    gNames = argv + 1;
    gCount = argc - 1;
    if (gCount < 1 || gCount > kMaxColours) return 2;
    for (int i = 0; i < gCount; i++)
      if (sscanf(gNames[i], "#%2x%2x%2x", &gColours[i][0], &gColours[i][1], &gColours[i][2]) != 3) return 2;
    gRefresh = RefreshRate();
    gObserver = [Observer new];
    [SCShareableContent getShareableContentWithCompletionHandler:^(SCShareableContent *content, NSError *error) {
      SCDisplay *display = nil;
      for (SCDisplay *d in content.displays)
        if (d.displayID == CGMainDisplayID()) display = d;
      if (display == nil) {
        fprintf(stderr, "presence-observer: no display: %s\n", error.localizedDescription.UTF8String);
        exit(1);
      }
      SCContentFilter *filter = [[SCContentFilter alloc] initWithDisplay:display excludingWindows:@[]];
      SCStreamConfiguration *config = [SCStreamConfiguration new];
      config.width = (size_t)round(filter.contentRect.size.width * filter.pointPixelScale);
      config.height = (size_t)round(filter.contentRect.size.height * filter.pointPixelScale);
      // Half a 60 Hz refresh: an interval of exactly one refresh drops frames that arrive early.
      config.minimumFrameInterval = CMTimeMake(1, 120);
      config.queueDepth = 8;
      config.pixelFormat = kCVPixelFormatType_32BGRA;
      config.colorSpaceName = kCGColorSpaceSRGB;
      config.showsCursor = NO;
      gStream = [[SCStream alloc] initWithFilter:filter configuration:config delegate:gObserver];
      NSError *failure = nil;
      dispatch_queue_t queue = dispatch_queue_create("omo.presence.observer", DISPATCH_QUEUE_SERIAL);
      if (![gStream addStreamOutput:gObserver type:SCStreamOutputTypeScreen sampleHandlerQueue:queue error:&failure])
        exit(1);
      [gStream startCaptureWithCompletionHandler:^(NSError *e) {
        if (e == nil) return;
        fprintf(stderr, "presence-observer: cannot start: %s\n", e.localizedDescription.UTF8String);
        exit(1);
      }];
    }];
    int chosen = 0;
    while (scanf("%d", &chosen) == 1) {
      if (chosen < 0 || chosen >= gCount) return 2;
      atomic_store(&gChosen, chosen);
    }
  }
  return 0;
}
