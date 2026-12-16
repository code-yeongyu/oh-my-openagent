<<<<<<<< HEAD:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-m85z2esv-lmycviDBGbSGNI-J.js
// omo:QO-ETfnJpJ80FQXxqn9RdOl8Z0Dj3773PqO65tVRQ-A:2OtnVWovb2mWf2neaVbKi5iLyktiWA38BauW0Yyll4Q
|||||||| c16f92d1cd:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-m85z2esv-PkoGw6F7COb1xg9R.js
// omo:ymjhqIRWnPNyvx0ITnwdCkrH-J72K8YB7torTW_54Ts:2OtnVWovb2mWf2neaVbKi5iLyktiWA38BauW0Yyll4Q
========
// omo:7bQcSb2NjIqn4C1DSd7S1OfUJU4RjVvLg_bo18hIUUw:2OtnVWovb2mWf2neaVbKi5iLyktiWA38BauW0Yyll4Q
>>>>>>>> origin/dev:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-m85z2esv-44NKq1ls_EcQZmB_.js
var r=class extends Error{reason;constructor(r,e){super(e),this.name="SyncFormatError",this.reason=r}},e=e=>{if(0===e.length||e.includes("=")||e.length%4==1)throw new r("bad_base64url","expected nonempty unpadded base64url");let n=[],t=0,a=0;for(let o of e){let e="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_".indexOf(o);if(-1===e)throw new r("bad_base64url",`foreign character: ${o}`);t=t<<6|e,a+=6,a>=8&&(a-=8,n.push(t>>a&255))}if(a>0&&t&(1<<a)-1)throw new r("bad_base64url","nonzero trailing bits: not canonical");return new Uint8Array(n)},n=r=>{let e=r.match(/../g);return Uint8Array.from((e??[]).map(r=>Number.parseInt(r,16)))};n("302e020100300506032b657004220420"),n("302a300506032b6570032100");export{e as ps};