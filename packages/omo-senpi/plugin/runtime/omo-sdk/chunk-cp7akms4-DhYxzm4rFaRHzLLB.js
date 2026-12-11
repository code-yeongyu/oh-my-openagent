<<<<<<<< HEAD:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-cp7akms4-ooEuujefv6Wo4F1O.js
// omo:SJ1M-mifpNaM8VPjzdvq-YXSM0yQLHHPKCnWaXcWCQw:XBjA821GgThIMoUEwUQGUnnr78EvIp4PCcAJaKZCA8Q
|||||||| 3c27bb3990:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-cp7akms4-R-Y2q_-Q5W6cXpam.js
// omo:66hL3xefrBgzs5wI4y43tguGN9QJuBwYBS3_IVRdEaQ:XBjA821GgThIMoUEwUQGUnnr78EvIp4PCcAJaKZCA8Q
========
// omo:5vwgFTztpmwIQtWohA7Qhpd_sZKMJZjDI2gNd5dubKQ:XBjA821GgThIMoUEwUQGUnnr78EvIp4PCcAJaKZCA8Q
>>>>>>>> origin/dev:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-cp7akms4-DhYxzm4rFaRHzLLB.js
var e=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,t=/^(?:rpc-\d+|[A-Za-z0-9_-]{16,})$/,r=/^rpc-\d+$/,a=/^[A-Za-z0-9_-]{22}$/,i=t=>e.test(t)||r.test(t)||a.test(t),n=/^[0-9a-f]{8}[0-9a-f-]*$/i,f=6,s="here",d=/^([^/]+)\/([^/]+)$/,c=/^[A-Za-z]:/,o=/^[.~]/;function $(e){let t=e.trim();if("self"===t)return{kind:"self"};let r=d.exec(t),a=r?.[1],i=r?.[2];return void 0===a||void 0===i||/\.jsonl$/i.test(t)||t.includes("\\")||c.test(a)||o.test(a)?{kind:"bare",text:t}:{kind:"device",device:a,thread:i,text:t}}var l=(e,t)=>`${e}/${t}`;function u(e){return e.normalize("NFKC").trim().toLowerCase().replace(/\s+/g," ")}export{t as Ai,l as Ft,i as Hn,$ as Pi,s as _n,n as fa,e as gt,u as ht,f as ya};