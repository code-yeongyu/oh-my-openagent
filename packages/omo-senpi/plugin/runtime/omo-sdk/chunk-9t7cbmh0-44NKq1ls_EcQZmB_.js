<<<<<<<< HEAD:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-9t7cbmh0-lmycviDBGbSGNI-J.js
// omo:kY9evOK2j7zHLCpBI9ZRk8g1VOT3Sdn9GYMfdRdYtls:2TasbQ8-xucE8H6e5ZlaHMXyauNJ1UDABKUEA3ldZV8
|||||||| c16f92d1cd:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-9t7cbmh0-PkoGw6F7COb1xg9R.js
// omo:0UZPGkdKLeUM769_s30d_IAAw_RDSf-YYMUYcQza4XA:2TasbQ8-xucE8H6e5ZlaHMXyauNJ1UDABKUEA3ldZV8
========
// omo:SVGHyAtQhoKJw3siAO5QJo1wH2zRxlKPoFocTRubSAI:2TasbQ8-xucE8H6e5ZlaHMXyauNJ1UDABKUEA3ldZV8
>>>>>>>> origin/dev:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-9t7cbmh0-44NKq1ls_EcQZmB_.js
var e=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,t=/^(?:rpc-\d+|[A-Za-z0-9_-]{16,})$/,r=/^rpc-\d+$/,a=/^[A-Za-z0-9_-]{22}$/,i=t=>e.test(t)||r.test(t)||a.test(t),n=/^[0-9a-f]{8}[0-9a-f-]*$/i,f=6,s="here",d=/^([^/]+)\/([^/]+)$/,c=/^[A-Za-z]:/,o=/^[.~]/;function $(e){let t=e.trim();if("self"===t)return{kind:"self"};let r=d.exec(t),a=r?.[1],i=r?.[2];return void 0===a||void 0===i||/\.jsonl$/i.test(t)||t.includes("\\")||c.test(a)||o.test(a)?{kind:"bare",text:t}:{kind:"device",device:a,thread:i,text:t}}var l=(e,t)=>`${e}/${t}`;function u(e){return e.normalize("NFKC").trim().toLowerCase().replace(/\s+/g," ")}export{n as $a,f as Fa,i as Jn,t as Ki,$ as Wi,e as _t,s as bn,l as jt,u as wt};