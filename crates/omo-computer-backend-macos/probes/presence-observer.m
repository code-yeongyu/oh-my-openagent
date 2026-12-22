// The test process of the cursor-glide leg: streams every refresh of the main display with NO window
// filtered out and prints one JSON line per sample with the session-colour pixels it saw. Pixels that
// already had the colour in the first frame, before the overlay starts, belong to the desktop.
//   presence-observer <#rrggbb>   (EOF on stdin ends it)
// "fresh" is false when the display had not changed since the previous sample.
//
// Build: clang -fobjc-arc -O2 -mmacosx-version-min=14.0 -framework Foundation -framework CoreGraphics
//   -framework CoreMedia -framework CoreVideo -framework ScreenCaptureKit presence-observer.m

#import <CoreMedia/CoreMedia.h>
#import <CoreVideo/CoreVideo.h>
#import <Foundation/Foundation.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>

static const int kTolerance = 40;  // Per channel, the same as examples/presence_glide.rs.
static unsigned gInk[3];
static uint8_t *gDesktop;  // One byte per pixel of the first frame: it already had the colour.
static size_t gWidth, gHeight;

@interface Observer : NSObject <SCStreamOutput, SCStreamDelegate>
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
  uint64_t at = (uint64_t)(CMTimeGetSeconds(stamp) * 1000);
  CVImageBufferRef image = CMSampleBufferGetImageBuffer(buffer);
  if (image == NULL) {
    printf("{\"t_ms\":%llu,\"fresh\":false}\n", at);
    fflush(stdout);
    return;
  }
  CVPixelBufferLockBaseAddress(image, kCVPixelBufferLock_ReadOnly);
  const uint8_t *base = CVPixelBufferGetBaseAddress(image);
  size_t stride = CVPixelBufferGetBytesPerRow(image);
  size_t width = CVPixelBufferGetWidth(image), height = CVPixelBufferGetHeight(image);
  BOOL first = gDesktop == NULL;
  if (first) {
    gWidth = width;
    gHeight = height;
    gDesktop = calloc(width * height, 1);
  }
  if (gDesktop == NULL || width != gWidth || height != gHeight) {
    fprintf(stderr, "presence-observer: the frame size changed\n");
    exit(1);
  }
  size_t ink = 0, left = width, top = height;
  for (size_t y = 0; y < height; y++) {
    const uint8_t *row = base + y * stride;
    for (size_t x = 0; x < width; x++) {
      const uint8_t *p = row + 4 * x;  // BGRA
      if (abs(p[2] - (int)gInk[0]) > kTolerance || abs(p[1] - (int)gInk[1]) > kTolerance ||
          abs(p[0] - (int)gInk[2]) > kTolerance)
        continue;
      if (first) gDesktop[y * width + x] = 1;
      if (gDesktop[y * width + x]) continue;
      ink++;
      left = MIN(left, x);
      top = MIN(top, y);
    }
  }
  CVPixelBufferUnlockBaseAddress(image, kCVPixelBufferLock_ReadOnly);
  printf("{\"t_ms\":%llu,\"fresh\":true,\"ink\":%zu,\"x\":%zu,\"y\":%zu}\n", at, ink, left, top);
  fflush(stdout);
}
@end

// Held for the process lifetime: the stream does not own its delegate.
static Observer *gObserver;
static SCStream *gStream;

int main(int argc, char **argv) {
  @autoreleasepool {
    if (argc != 2 || sscanf(argv[1], "#%2x%2x%2x", &gInk[0], &gInk[1], &gInk[2]) != 3)
      return 2;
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
    while (getchar() != EOF) {
    }
  }
  return 0;
}
