<<<<<<<< HEAD:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-ase63am9-BpQM1J1VzPSdhCUM.js
// omo:IsyUZhDgLVQS6gh4snbM634B-sl0ym-h2RtrvEdx4z4:N-GxaEZ3sK5sR3O5fJDGFmWlzi56Sz9sAqNB9QwSB-4
|||||||| b9ef4a07ff9:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-ase63am9-86AeAGV0DKgk43AE.js
// omo:9ivnNcEzmNP0yAEDR1c45DL0TSXZ7qyDZ8huAr277sY:N-GxaEZ3sK5sR3O5fJDGFmWlzi56Sz9sAqNB9QwSB-4
========
// omo:bufY89q-NgoW-w9PO8rRcIhwX4EeYkXSRpF1lH9Fjq4:N-GxaEZ3sK5sR3O5fJDGFmWlzi56Sz9sAqNB9QwSB-4
>>>>>>>> origin/dev:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-ase63am9-WyPYGvSciYwSesiI.js
var e=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,t=/^(?:rpc-\d+|[A-Za-z0-9_-]{16,})$/,r=/^rpc-\d+$/,a=/^[A-Za-z0-9_-]{22}$/,i=t=>e.test(t)||r.test(t)||a.test(t),n=/^[0-9a-f]{8}[0-9a-f-]*$/i,f=6,s="here",d=/^([^/]+)\/([^/]+)$/,c=/^[A-Za-z]:/,o=/^[.~]/;function $(e){let t=e.trim();if("self"===t)return{kind:"self"};let r=d.exec(t),a=r?.[1],i=r?.[2];return void 0===a||void 0===i||/\.jsonl$/i.test(t)||t.includes("\\")||c.test(a)||o.test(a)?{kind:"bare",text:t}:{kind:"device",device:a,thread:i,text:t}}var l=(e,t)=>`${e}/${t}`;function u(e){return e.normalize("NFKC").trim().toLowerCase().replace(/\s+/g," ")}export{f as $a,t as Gi,$ as Ki,n as Na,i as Vn,u as _t,s as bn,e as ht,l as jt};