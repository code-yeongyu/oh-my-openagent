<<<<<<<< HEAD:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-yb47ccd7-4mnI18krt5W_kPae.js
// omo:p-VorLA6KWoF47EyHD6KyTI7snW7K4aiUZ_dKbSRTSY:_gg5XUHwM-QGDDh-BGJ8Q2YtKEqvqvS6yDcAWg6kGak
|||||||| 122b3fe552:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-yb47ccd7-ly61Ae4ViFfpUDuK.js
// omo:s-Qy-j4pcdvwtOauINermVNQCtTcAdBXC3lLWR-h0Gg:_gg5XUHwM-QGDDh-BGJ8Q2YtKEqvqvS6yDcAWg6kGak
========
// omo:W4wLRYJLroQk89f42vTR0JTniOkJSlNW1tEvQGNd-gY:_gg5XUHwM-QGDDh-BGJ8Q2YtKEqvqvS6yDcAWg6kGak
>>>>>>>> origin/dev:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-yb47ccd7-xSA1b4ZRM5hYmJx6.js
var r=class extends Error{reason;constructor(r,e){super(e),this.name="SyncFormatError",this.reason=r}},e=e=>{if(0===e.length||e.includes("=")||e.length%4==1)throw new r("bad_base64url","expected nonempty unpadded base64url");let n=[],t=0,a=0;for(let o of e){let e="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_".indexOf(o);if(-1===e)throw new r("bad_base64url",`foreign character: ${o}`);t=t<<6|e,a+=6,a>=8&&(a-=8,n.push(t>>a&255))}if(a>0&&t&(1<<a)-1)throw new r("bad_base64url","nonzero trailing bits: not canonical");return new Uint8Array(n)},n=r=>{let e=r.match(/../g);return Uint8Array.from((e??[]).map(r=>Number.parseInt(r,16)))};n("302e020100300506032b657004220420"),n("302a300506032b6570032100");export{e as Is};