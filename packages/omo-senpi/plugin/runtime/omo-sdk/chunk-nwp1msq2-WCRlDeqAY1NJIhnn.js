<<<<<<<< HEAD:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-nwp1msq2-c0qiGjdfXdWuwpLK.js
// omo:_AKEqqEx38hKRmuhSFmVEzvPiDAjYg4my3H5Elnr1Zw:hK5LqjnPivACCGnxwXNvsJLNaGu-LjUp3zkwe_428Xw
|||||||| 0bb851995f:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-nwp1msq2-IUv_WvzFR6SrnWBp.js
// omo:YIZ-25_FCVyfo9DFqKrZS2KDaUPxF2HbN5KvWXAg6Hk:hK5LqjnPivACCGnxwXNvsJLNaGu-LjUp3zkwe_428Xw
========
// omo:sKWFewFSeVkpLCjkL3n7P07EHjhUDochD27ItnlUmGM:hK5LqjnPivACCGnxwXNvsJLNaGu-LjUp3zkwe_428Xw
>>>>>>>> origin/dev:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-nwp1msq2-WCRlDeqAY1NJIhnn.js
var r=class extends Error{reason;constructor(r,e){super(e),this.name="SyncFormatError",this.reason=r}},e=e=>{if(0===e.length||e.includes("=")||e.length%4==1)throw new r("bad_base64url","expected nonempty unpadded base64url");let n=[],t=0,a=0;for(let o of e){let e="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_".indexOf(o);if(-1===e)throw new r("bad_base64url",`foreign character: ${o}`);t=t<<6|e,a+=6,a>=8&&(a-=8,n.push(t>>a&255))}if(a>0&&t&(1<<a)-1)throw new r("bad_base64url","nonzero trailing bits: not canonical");return new Uint8Array(n)},n=r=>{let e=r.match(/../g);return Uint8Array.from((e??[]).map(r=>Number.parseInt(r,16)))};n("302e020100300506032b657004220420"),n("302a300506032b6570032100");export{e as ms};