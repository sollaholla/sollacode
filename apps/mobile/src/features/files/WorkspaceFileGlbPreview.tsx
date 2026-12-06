import {
  downloadGlbAsset,
  formatGlbByteSize,
  GlbDownloadError,
  type GlbDownloadProgress,
} from "@t3tools/client-runtime/state/glb-download";
import { GlbParseError, validateGlbHeader } from "@t3tools/shared/glbParser";
import { fetch as expoFetch } from "expo/fetch";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Pressable, useColorScheme, View } from "react-native";
import { WebView, type WebViewMessageEvent } from "react-native-webview";

import { AppText as Text } from "../../components/AppText";
import { EmptyState } from "../../components/EmptyState";
import {
  iterGlbBase64Chunks,
  MOBILE_GLB_CHUNK_BYTES,
  planGlbCacheEviction,
  type CachedGlbEntry,
} from "./workspaceFileGlbPreview.logic";

const MOBILE_GLB_AUTO_LOAD_MAX_BYTES = 50 * 1024 * 1024; // 50 MiB on mobile links
const CHUNKS_PER_EVENT_LOOP_YIELD = 4;

type MobileGlbPhase =
  | { readonly kind: "waiting-url" }
  | { readonly kind: "downloading"; readonly progress: GlbDownloadProgress | null }
  | { readonly kind: "confirm-large"; readonly totalBytes: number }
  | {
      readonly kind: "error";
      readonly title: string;
      readonly detail: string;
      readonly retryable: boolean;
    }
  | {
      readonly kind: "ready";
      readonly transferId: number;
      readonly byteLength: number;
    };

/**
 * Compact, self-contained HTML/JS PBR viewer for WKWebView / Android WebView.
 * Receives the already-downloaded GLB bytes in base64 chunks from React Native
 * so remote LAN/Tailscale/relay files never re-download or hit WebView auth/CORS.
 * Uses WebGL2 (with WebGL1 fallback) and on-demand rendering (0% idle GPU).
 */
function buildMobileGlbViewerHtml(isDark: boolean): string {
  const bg = isDark ? "#0e0e10" : "#f4f3f1";
  const fg = isDark ? "#e6e3dc" : "#1f1d1a";
  const accent = isDark ? "#d9a93a" : "#8a5a00";
  const accentBg = isDark ? "rgba(217,169,58,0.18)" : "rgba(138,90,0,0.12)";
  const pillBg = isDark ? "rgba(20,20,22,0.82)" : "rgba(255,255,255,0.86)";
  const pillBorder = isDark ? "rgba(255,255,255,0.12)" : "rgba(0,0,0,0.1)";
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta
  http-equiv="Content-Security-Policy"
  content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src blob: data:; connect-src 'none'; form-action 'none'; base-uri 'none'"
/>
<meta name="viewport" content="width=device-width,initial-scale=1" />
<style>
  html,body,#c{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:${bg};color:${fg};font-family:-apple-system,system-ui,sans-serif;touch-action:none;-webkit-user-select:none;user-select:none}
  .hud{position:fixed;left:10px;top:10px;display:flex;gap:6px;pointer-events:none}
  .pill{font-size:11px;padding:3px 8px;border-radius:8px;background:${pillBg};border:1px solid ${pillBorder};backdrop-filter:blur(6px)}
  .gold{color:${accent};font-weight:600}
  .bar{position:fixed;bottom:14px;left:50%;transform:translateX(-50%);display:flex;gap:8px;padding:4px;border-radius:999px;background:${pillBg};border:1px solid ${pillBorder};backdrop-filter:blur(8px)}
  button{background:transparent;color:${fg};border:0;font-size:13px;font-weight:500;min-height:44px;min-width:44px;padding:10px 14px;border-radius:999px}
  button.on{background:${accentBg};color:${accent}}
</style>
</head>
<body>
<canvas id="c"></canvas>
<div class="hud"><span id="backend" class="pill gold">GPU</span><span id="stats" class="pill"></span></div>
<div class="bar">
  <button id="btnReset" type="button">Reset</button>
  <button id="btnWire" type="button" aria-pressed="false">Wireframe</button>
  <button id="btnGrid" type="button" class="on" aria-pressed="true">Grid</button>
</div>
<script>
(function(){
  const IS_DARK = ${isDark ? "true" : "false"};
  const post = (msg) => { try { window.ReactNativeWebView && window.ReactNativeWebView.postMessage(JSON.stringify(msg)); } catch (err) { console.debug("[glbPreview] postMessage failed", err); } };
  const canvas = document.getElementById("c");
  const backendEl = document.getElementById("backend");
  const statsEl = document.getElementById("stats");
  let gl = canvas.getContext("webgl2", { antialias: true, alpha: false, depth: true });
  let isGL2 = !!gl;
  if (!gl) gl = canvas.getContext("webgl", { antialias: true, alpha: false, depth: true });
  if (!gl) { post({ type: "error", message: "WebGL is unavailable on this device." }); return; }
  backendEl.textContent = isGL2 ? "WebGL2" : "WebGL";
  const hasU32 = isGL2 || !!gl.getExtension("OES_element_index_uint");

  const vsSrc = \`precision highp float;
attribute vec3 aPos; attribute vec3 aNorm; attribute vec2 aUv;
uniform mat4 uVP; uniform mat4 uM; uniform mat3 uN;
varying vec3 vP; varying vec3 vN; varying vec2 vUv;
void main(){ vec4 wp = uM * vec4(aPos,1.0); gl_Position = uVP * wp; vP = wp.xyz; vec3 rn = uN * aNorm; vN = dot(rn,rn)>1e-10 ? normalize(rn) : vec3(0.0,1.0,0.0); vUv = aUv; }\`;
  const fsSrc = \`precision highp float;
varying vec3 vP; varying vec3 vN; varying vec2 vUv;
uniform vec3 uEye; uniform vec4 uBase; uniform vec4 uMR; uniform vec3 uEmissive; uniform float uHasTex; uniform float uWire; uniform float uDark;
uniform sampler2D uTex;
vec3 lin(vec3 c){return pow(max(c,0.0),vec3(2.2));}
vec3 srgb(vec3 c){return pow(max(c,0.0),vec3(1.0/2.2));}
vec3 aces(vec3 x){return clamp((x*(2.51*x+0.03))/(x*(2.43*x+0.59)+0.14),0.0,1.0);}
vec3 light(vec3 N,vec3 V,vec3 L,vec3 rad,vec3 alb,float m,float r){
  float nl=max(dot(N,L),0.0); if(nl<=0.0) return vec3(0.0);
  vec3 H=normalize(V+L); float nv=max(dot(N,V),0.001), nh=max(dot(N,H),0.0), hv=max(dot(H,V),0.0);
  float a=max(r*r,0.045), a2=a*a, d=nh*nh*(a2-1.0)+1.0, D=a2/max(3.14159*d*d,1e-5);
  float k=(r+1.0), k2=k*k/8.0, G=(nv/(nv*(1.0-k2)+k2))*(nl/(nl*(1.0-k2)+k2));
  vec3 F0=mix(vec3(0.04),alb,m), F=F0+(1.0-F0)*pow(clamp(1.0-hv,0.0,1.0),5.0);
  return ((1.0-F)*(1.0-m)*alb/3.14159 + (D*G*F)/max(4.0*nv*nl,1e-4))*rad*nl;
}
void main(){
  if(uWire>0.5){ gl_FragColor=vec4(0.88,0.72,0.30,0.62); return; }
  vec4 b = uBase;
  if(uHasTex>0.5){ vec4 t = texture2D(uTex, vUv); b *= vec4(lin(t.rgb), t.a); }
  if(uMR.z>0.0 && b.a<uMR.z) discard;
  if(uMR.w>0.5){ gl_FragColor=vec4(srgb(aces(b.rgb)),b.a); return; }
  vec3 N = dot(vN,vN)>1e-10 ? normalize(vN) : vec3(0.0,1.0,0.0); if(!gl_FrontFacing) N = -N;
  vec3 toEye = uEye - vP;
  vec3 V = dot(toEye,toEye)>1e-10 ? normalize(toEye) : vec3(0.0,0.0,1.0);
  float m = clamp(uMR.x,0.0,1.0), r = clamp(uMR.y,0.05,1.0);
  vec3 Lo = light(N,V,normalize(vec3(0.65,0.85,0.6)),vec3(2.3,2.2,2.0),b.rgb,m,r)
          + light(N,V,normalize(vec3(-0.75,0.35,0.45)),vec3(0.85,0.94,1.12),b.rgb,m,r)
          + light(N,V,normalize(vec3(-0.2,0.65,-0.85)),vec3(1.1,1.04,0.92),b.rgb,m,r);
  vec3 hemi = mix(mix(vec3(0.38),vec3(0.75),N.y*0.5+0.5), mix(vec3(0.12),vec3(0.32),N.y*0.5+0.5), uDark);
  gl_FragColor = vec4(srgb(aces(Lo + hemi*b.rgb*0.72 + uEmissive)), b.a);
}\`;
  function prog(vs,fs){
    const s1=gl.createShader(gl.VERTEX_SHADER); gl.shaderSource(s1,vs); gl.compileShader(s1);
    const s2=gl.createShader(gl.FRAGMENT_SHADER); gl.shaderSource(s2,fs); gl.compileShader(s2);
    const p=gl.createProgram(); gl.attachShader(p,s1); gl.attachShader(p,s2);
    gl.bindAttribLocation(p,0,"aPos"); gl.bindAttribLocation(p,1,"aNorm"); gl.bindAttribLocation(p,2,"aUv");
    gl.linkProgram(p); return p;
  }
  const pbr = prog(vsSrc, fsSrc);
  const U = {
    vp: gl.getUniformLocation(pbr,"uVP"), m: gl.getUniformLocation(pbr,"uM"), n: gl.getUniformLocation(pbr,"uN"),
    eye: gl.getUniformLocation(pbr,"uEye"), base: gl.getUniformLocation(pbr,"uBase"), mr: gl.getUniformLocation(pbr,"uMR"),
    emissive: gl.getUniformLocation(pbr,"uEmissive"),
    hasTex: gl.getUniformLocation(pbr,"uHasTex"), wire: gl.getUniformLocation(pbr,"uWire"),
    dark: gl.getUniformLocation(pbr,"uDark"), tex: gl.getUniformLocation(pbr,"uTex"),
  };

  let items = [], ownedTex = [], gridBuf = null, gridCount = 0, center = [0,0,0], radius = 1;
  let yaw = 0.68, pitch = 0.32, dist = 3, tgt = [0,0,0], wireframe = false, showGrid = true;
  let dirty = false, raf = 0;

  function mul4(a,b){ const o=new Float32Array(16); for(let c=0;c<4;c++)for(let r=0;r<4;r++)o[c*4+r]=a[r]*b[c*4]+a[4+r]*b[c*4+1]+a[8+r]*b[c*4+2]+a[12+r]*b[c*4+3]; return o; }
  function persp(fov,asp,n,f){ const o=new Float32Array(16), t=1/Math.tan(fov*0.5), nf=1/(n-f); o[0]=t/Math.max(asp,1e-4); o[5]=t; o[10]=(f+n)*nf; o[11]=-1; o[14]=2*f*n*nf; return o; }
  function lookAt(e,t){
    let zx=e[0]-t[0],zy=e[1]-t[1],zz=e[2]-t[2],zl=Math.hypot(zx,zy,zz)||1; zx/=zl;zy/=zl;zz/=zl;
    let xx=zz,xz=-zx,xl=Math.hypot(xx,xz); if(xl<1e-6){xx=1;xz=0;}else{xx/=xl;xz/=xl;}
    const yx=zy*xz, yy=zz*xx-zx*xz, yz=-zy*xx;
    return new Float32Array([xx,yx,zx,0, 0,yy,zy,0, xz,yz,zz,0, -(xx*e[0]+xz*e[2]),-(yx*e[0]+yy*e[1]+yz*e[2]),-(zx*e[0]+zy*e[1]+zz*e[2]),1]);
  }
  function schedule(){ if(!dirty){ dirty=true; raf=requestAnimationFrame(draw); } }
  function resize(){
    const dpr=Math.min(window.devicePixelRatio||1,2);
    canvas.width=Math.max(1,Math.round(window.innerWidth*dpr));
    canvas.height=Math.max(1,Math.round(window.innerHeight*dpr));
    schedule();
  }
  window.addEventListener("resize", resize);
  function draw(){
    dirty=false; raf=0;
    gl.viewport(0,0,canvas.width,canvas.height);
    if(IS_DARK) gl.clearColor(0.055,0.055,0.06,1); else gl.clearColor(0.955,0.952,0.945,1);
    gl.enable(gl.DEPTH_TEST); gl.depthMask(true); gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT);
    if(!items.length) return;
    const cp=Math.cos(pitch), sp=Math.sin(pitch), sy=Math.sin(yaw), cy=Math.cos(yaw);
    const eye=[tgt[0]+dist*cp*sy, tgt[1]+dist*sp, tgt[2]+dist*cp*cy];
    const vp=mul4(persp(0.733, canvas.width/Math.max(canvas.height,1), Math.max(radius*0.005,dist*0.004), Math.max(dist+radius*6,radius*40)), lookAt(eye,tgt));
    gl.useProgram(pbr); gl.uniformMatrix4fv(U.vp,false,vp); gl.uniform3fv(U.eye,eye); gl.uniform1f(U.dark,IS_DARK?1:0); gl.uniform1i(U.tex,0);
    if(showGrid && gridBuf){
      gl.disable(gl.CULL_FACE); gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA); gl.depthMask(false);
      gl.uniformMatrix4fv(U.m,false,new Float32Array([1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1]));
      gl.uniformMatrix3fv(U.n,false,new Float32Array([1,0,0,0,1,0,0,0,1]));
      gl.uniform4f(U.base,0.5,0.48,0.44,0.22); gl.uniform1f(U.hasTex,0); gl.uniform1f(U.wire,1);
      gl.bindBuffer(gl.ARRAY_BUFFER,gridBuf); gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0,3,gl.FLOAT,false,32,0);
      gl.disableVertexAttribArray(1); gl.disableVertexAttribArray(2); gl.drawArrays(gl.LINES,0,gridCount);
    }
    const drawList = (list, blend) => {
      if(blend){ gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA); gl.depthMask(false); }
      else { gl.disable(gl.BLEND); gl.depthMask(true); }
      gl.uniform1f(U.wire,0);
      for(const it of list){
        if(it.doubleSided) gl.disable(gl.CULL_FACE); else { gl.enable(gl.CULL_FACE); gl.cullFace(gl.BACK); gl.frontFace(it.inv ? gl.CW : gl.CCW); }
        gl.uniformMatrix4fv(U.m,false,it.m); gl.uniformMatrix3fv(U.n,false,it.n);
        gl.uniform4fv(U.base,it.base); gl.uniform4f(U.mr,it.metallic,it.roughness,it.alphaCutoff,it.unlit?1:0);
        gl.uniform3fv(U.emissive,it.emissive);
        gl.uniform1f(U.hasTex, it.tex ? 1 : 0);
        if(it.tex){ gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D,it.tex); }
        gl.bindBuffer(gl.ARRAY_BUFFER,it.vbo);
        gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0,3,gl.FLOAT,false,32,0);
        gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1,3,gl.FLOAT,false,32,12);
        gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2,2,gl.FLOAT,false,32,24);
        if(it.ibo){ gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,it.ibo); gl.drawElements(gl.TRIANGLES,it.count,it.itype,0); }
        else gl.drawArrays(gl.TRIANGLES,0,it.count);
        if(wireframe && it.wbo){
          gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA); gl.depthMask(false); gl.uniform1f(U.wire,1);
          gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,it.wbo); gl.drawElements(gl.LINES,it.wcount,it.itype,0);
          if(!blend){ gl.disable(gl.BLEND); gl.depthMask(true); } gl.uniform1f(U.wire,0);
        }
      }
    };
    drawList(items.filter(i=>!i.blend), false);
    drawList(items.filter(i=>i.blend), true);
    gl.depthMask(true);
  }

  let pts = new Map(), pinch = null;
  canvas.addEventListener("pointerdown", e => { canvas.setPointerCapture(e.pointerId); pts.set(e.pointerId,{x:e.clientX,y:e.clientY}); if(pts.size===2){const a=[...pts.values()]; pinch={d:Math.max(Math.hypot(a[1].x-a[0].x,a[1].y-a[0].y),1),mx:(a[0].x+a[1].x)/2,my:(a[0].y+a[1].y)/2};}});
  canvas.addEventListener("pointermove", e => {
    const p=pts.get(e.pointerId); if(!p) return;
    const dx=e.clientX-p.x, dy=e.clientY-p.y; p.x=e.clientX; p.y=e.clientY;
    if(pts.size===2 && pinch){
      const a=[...pts.values()], nd=Math.max(Math.hypot(a[1].x-a[0].x,a[1].y-a[0].y),1), mx=(a[0].x+a[1].x)/2, my=(a[0].y+a[1].y)/2;
      dist=Math.max(radius*0.35,Math.min(radius*18,dist*(pinch.d/nd)));
      const sc=(2*dist*Math.tan(0.366))/Math.max(window.innerHeight,1);
      const px=-(mx-pinch.mx)*sc, py=(my-pinch.my)*sc;
      tgt[0]+=Math.cos(yaw)*px - Math.sin(yaw)*Math.sin(pitch)*py;
      tgt[1]+=Math.cos(pitch)*py;
      tgt[2]+=-Math.sin(yaw)*px - Math.cos(yaw)*Math.sin(pitch)*py;
      pinch={d:nd,mx,my}; schedule(); return;
    }
    yaw -= dx*0.008; pitch = Math.max(-1.5, Math.min(1.5, pitch + dy*0.008)); schedule();
  });
  const endP = e => { pts.delete(e.pointerId); if(pts.size<2) pinch=null; };
  canvas.addEventListener("pointerup", endP); canvas.addEventListener("pointercancel", endP);
  document.getElementById("btnReset").onclick = () => { yaw=0.68; pitch=0.32; tgt=[...center]; dist=(radius/Math.sin(0.366))*1.22; schedule(); };
  document.getElementById("btnWire").onclick = function(){ wireframe=!wireframe; this.classList.toggle("on",wireframe); this.setAttribute("aria-pressed",String(wireframe)); schedule(); };
  document.getElementById("btnGrid").onclick = function(){ showGrid=!showGrid; this.classList.toggle("on",showGrid); this.setAttribute("aria-pressed",String(showGrid)); schedule(); };

  let transferBytes = null, transferOffset = 0;
  window.__sollaGlbStart = (totalBytes) => {
    transferBytes = new Uint8Array(totalBytes);
    transferOffset = 0;
  };
  window.__sollaGlbChunk = (chunk) => {
    if (!transferBytes) return;
    const binStr = atob(chunk);
    for (let i = 0; i < binStr.length; i++) {
      transferBytes[transferOffset++] = binStr.charCodeAt(i);
    }
  };
  window.__sollaGlbCommit = () => {
    try {
      const bytes = transferBytes;
      transferBytes = null;
      transferOffset = 0;
      if (!bytes) return;
      loadGlb(bytes);
    } catch (e) { post({ type: "error", message: String(e && e.message || e) }); }
  };

  function disposeScene(){
    for(const it of items){ if(it.vbo) gl.deleteBuffer(it.vbo); if(it.ibo) gl.deleteBuffer(it.ibo); if(it.wbo) gl.deleteBuffer(it.wbo); }
    for(const t of ownedTex) gl.deleteTexture(t);
    if(gridBuf){ gl.deleteBuffer(gridBuf); gridBuf=null; }
    items=[]; ownedTex=[]; gridCount=0;
  }
  function normalMat3(m){
    const a00=m[0],a01=m[1],a02=m[2], a10=m[4],a11=m[5],a12=m[6], a20=m[8],a21=m[9],a22=m[10];
    const b01=a22*a11-a12*a21, b11=-a22*a10+a12*a20, b21=a21*a10-a11*a20;
    const det=a00*b01+a01*b11+a02*b21;
    if(Math.abs(det)<1e-12) return new Float32Array([1,0,0,0,1,0,0,0,1]);
    const id=1/det;
    return new Float32Array([b01*id,b11*id,b21*id,(-a22*a01+a02*a21)*id,(a22*a00-a02*a20)*id,(-a21*a00+a01*a20)*id,(a12*a01-a02*a11)*id,(-a12*a00+a02*a10)*id,(a11*a00-a01*a10)*id]);
  }
  function loadGlb(bytes){
    disposeScene();
    const dv=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
    let off=12, jsonChunk=null, binChunk=null;
    const totalLen=dv.getUint32(8,true);
    while(off+8<=totalLen){
      const cl=dv.getUint32(off,true), ct=dv.getUint32(off+4,true);
      if(ct===0x4e4f534a && !jsonChunk) jsonChunk=bytes.subarray(off+8,off+8+cl);
      else if(ct===0x004e4942 && !binChunk) binChunk=bytes.subarray(off+8,off+8+cl);
      off+=8+cl;
    }
    const g=JSON.parse(new TextDecoder().decode(jsonChunk));
    const bvs=g.bufferViews||[], accs=g.accessors||[], mats=g.materials||[], texs=g.textures||[], imgs=g.images||[];
    const imgTex=imgs.map(im=>{
      if(im.bufferView===undefined||!binChunk) return null;
      const bv=bvs[im.bufferView]; if(!bv) return null;
      const sl=binChunk.subarray(bv.byteOffset||0,(bv.byteOffset||0)+bv.byteLength);
      const url=URL.createObjectURL(new Blob([sl],{type:im.mimeType||"image/png"}));
      const t=gl.createTexture(); ownedTex.push(t); const el=new Image();
      el.onload=()=>{ URL.revokeObjectURL(url); gl.bindTexture(gl.TEXTURE_2D,t); gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,el); gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE); schedule(); };
      el.onerror=()=>{ URL.revokeObjectURL(url); };
      el.src=url; return t;
    });
    const sz={5120:1,5121:1,5122:2,5123:2,5125:4,5126:4}, nc={SCALAR:1,VEC2:2,VEC3:3,VEC4:4};
    function readAcc(ai){
      const a=accs[ai], k=nc[a.type], cs=sz[a.componentType], out=new Float32Array(a.count*k);
      if(a.bufferView===undefined||!binChunk) return out;
      const bv=bvs[a.bufferView], st=bv.byteStride||k*cs, base=(bv.byteOffset||0)+(a.byteOffset||0), norm=!!a.normalized;
      for(let i=0;i<a.count;i++)for(let c=0;c<k;c++){
        const p=base+i*st+c*cs;
        let v=a.componentType===5126?dv.getFloat32(p,true):a.componentType===5123?dv.getUint16(p,true)/(norm?65535:1):a.componentType===5122?Math.max(dv.getInt16(p,true)/(norm?32767:1),-1):a.componentType===5121?dv.getUint8(p)/(norm?255:1):a.componentType===5120?Math.max(dv.getInt8(p)/(norm?127:1),-1):dv.getUint32(p,true);
        out[i*k+c]=v;
      }
      return out;
    }
    function readIdx(ai){
      const a=accs[ai], out=new Uint32Array(a.count);
      if(a.bufferView===undefined||!binChunk) return out;
      const bv=bvs[a.bufferView], cs=sz[a.componentType], st=bv.byteStride||cs, base=(bv.byteOffset||0)+(a.byteOffset||0);
      for(let i=0;i<a.count;i++){ const p=base+i*st; out[i]=a.componentType===5121?dv.getUint8(p):a.componentType===5123?dv.getUint16(p,true):dv.getUint32(p,true); }
      return out;
    }
    function nodeMat(nd){
      if(nd.matrix&&nd.matrix.length===16) return Float32Array.from(nd.matrix);
      const t=nd.translation||[0,0,0], q=nd.rotation||[0,0,0,1], s=nd.scale||[1,1,1];
      const [qx,qy,qz,qw]=q, x2=qx+qx,y2=qy+qy,z2=qz+qz, xx=qx*x2,xy=qx*y2,xz=qx*z2,yy=qy*y2,yz=qy*z2,zz=qz*z2,wx=qw*x2,wy=qw*y2,wz=qw*z2;
      return new Float32Array([(1-yy-zz)*s[0],(xy+wz)*s[0],(xz-wy)*s[0],0,(xy-wz)*s[1],(1-xx-zz)*s[1],(yz+wx)*s[1],0,(xz+wy)*s[2],(yz-wx)*s[2],(1-xx-yy)*s[2],0,t[0],t[1],t[2],1]);
    }
    let min=[1e9,1e9,1e9], max=[-1e9,-1e9,-1e9], tris=0;
    const nodes=g.nodes||[], meshes=g.meshes||[];
    function walk(ni, pm, depth){
      if(depth>128) return;
      const nd=nodes[ni]; if(!nd) return; const wm=mul4(pm,nodeMat(nd));
      if(nd.mesh!==undefined && meshes[nd.mesh]){
        const det=wm[0]*(wm[5]*wm[10]-wm[6]*wm[9])-wm[1]*(wm[4]*wm[10]-wm[6]*wm[8])+wm[2]*(wm[4]*wm[9]-wm[5]*wm[8]);
        const nm=normalMat3(wm);
        for(const pr of (meshes[nd.mesh].primitives||[])){
          if(pr.attributes.POSITION===undefined) continue;
          const mode=pr.mode===undefined?4:pr.mode;
          if(mode!==4&&mode!==5&&mode!==6) continue;
          const pos=readAcc(pr.attributes.POSITION), vc=pos.length/3;
          let idx=pr.indices!==undefined?readIdx(pr.indices):null;
          if(mode===5||mode===6){
            const rawLen=idx?idx.length:vc, triN=Math.max(0,rawLen-2), exp=new Uint32Array(triN*3);
            const at=k=>idx?idx[k]:k;
            for(let t=0;t<triN;t++){
              if(mode===5){ if((t&1)===0){exp[t*3]=at(t);exp[t*3+1]=at(t+1);exp[t*3+2]=at(t+2);}else{exp[t*3]=at(t+1);exp[t*3+1]=at(t);exp[t*3+2]=at(t+2);} }
              else { exp[t*3]=at(0);exp[t*3+1]=at(t+1);exp[t*3+2]=at(t+2); }
            }
            idx=exp;
          }
          let norm=pr.attributes.NORMAL!==undefined?readAcc(pr.attributes.NORMAL):new Float32Array(vc*3);
          if(pr.attributes.NORMAL===undefined){
            const ic=idx?idx.length:vc;
            for(let i=0;i+2<ic;i+=3){
              const a=idx?idx[i]:i,b=idx?idx[i+1]:i+1,c=idx?idx[i+2]:i+2;
              const ax=pos[a*3],ay=pos[a*3+1],az=pos[a*3+2],bx=pos[b*3]-ax,by=pos[b*3+1]-ay,bz=pos[b*3+2]-az,cx=pos[c*3]-ax,cy=pos[c*3+1]-ay,cz=pos[c*3+2]-az;
              const nx=by*cz-bz*cy,ny=bz*cx-bx*cz,nz=bx*cy-by*cx;
              for(const v of [a,b,c]){norm[v*3]+=nx;norm[v*3+1]+=ny;norm[v*3+2]+=nz;}
            }
          }
          const uv=pr.attributes.TEXCOORD_0!==undefined?readAcc(pr.attributes.TEXCOORD_0):null;
          const pk=new Float32Array(vc*8);
          for(let v=0;v<vc;v++){
            const px=pos[v*3],py=pos[v*3+1],pz=pos[v*3+2];
            const wx=wm[0]*px+wm[4]*py+wm[8]*pz+wm[12], wy=wm[1]*px+wm[5]*py+wm[9]*pz+wm[13], wz=wm[2]*px+wm[6]*py+wm[10]*pz+wm[14];
            if(wx<min[0])min[0]=wx;if(wy<min[1])min[1]=wy;if(wz<min[2])min[2]=wz;
            if(wx>max[0])max[0]=wx;if(wy>max[1])max[1]=wy;if(wz>max[2])max[2]=wz;
            pk[v*8]=px;pk[v*8+1]=py;pk[v*8+2]=pz;pk[v*8+3]=norm[v*3];pk[v*8+4]=norm[v*3+1];pk[v*8+5]=norm[v*3+2];
            pk[v*8+6]=uv?uv[v*2]:0;pk[v*8+7]=uv?uv[v*2+1]:0;
          }
          const vbo=gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER,vbo); gl.bufferData(gl.ARRAY_BUFFER,pk,gl.STATIC_DRAW);
          let ibo=null, itype=hasU32?gl.UNSIGNED_INT:gl.UNSIGNED_SHORT, cnt=idx?idx.length:vc;
          if(idx){ ibo=gl.createBuffer(); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,ibo); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER,hasU32?idx:Uint16Array.from(idx),gl.STATIC_DRAW); }
          const tc=Math.min(Math.floor(cnt/3),80000), wi=new Uint32Array(tc*6);
          for(let t=0;t<tc;t++){ const a=idx?idx[t*3]:t*3,b=idx?idx[t*3+1]:t*3+1,c=idx?idx[t*3+2]:t*3+2; wi[t*6]=a;wi[t*6+1]=b;wi[t*6+2]=b;wi[t*6+3]=c;wi[t*6+4]=c;wi[t*6+5]=a; }
          const wbo=gl.createBuffer(); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,wbo); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER,hasU32?wi:Uint16Array.from(wi),gl.STATIC_DRAW);
          const mt=pr.material!==undefined?mats[pr.material]:null, pbrM=mt&&mt.pbrMetallicRoughness;
          const ti=pbrM&&pbrM.baseColorTexture&&texs[pbrM.baseColorTexture.index];
          items.push({ vbo, ibo, wbo, itype, count:cnt, wcount:wi.length, m:wm, n:nm, inv:det<0, doubleSided:!!(mt&&mt.doubleSided), blend:!!(mt&&mt.alphaMode==="BLEND"), alphaCutoff:mt&&mt.alphaMode==="MASK"?(mt.alphaCutoff!==undefined?mt.alphaCutoff:0.5):0, unlit:!!(mt&&mt.extensions&&mt.extensions.KHR_materials_unlit), emissive:(mt&&mt.emissiveFactor)||[0,0,0], base:(pbrM&&pbrM.baseColorFactor)||[0.82,0.82,0.84,1], metallic:pbrM&&pbrM.metallicFactor!==undefined?pbrM.metallicFactor:0.1, roughness:pbrM&&pbrM.roughnessFactor!==undefined?pbrM.roughnessFactor:0.72, tex:ti&&ti.source!==undefined?imgTex[ti.source]:null });
          tris+=Math.floor(cnt/3);
        }
      }
      for(const ch of (nd.children||[])) walk(ch,wm,depth+1);
    }
    const id=new Float32Array([1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1]);
    const sc=(g.scenes||[])[g.scene||0]||(g.scenes||[])[0];
    for(const r of (sc&&sc.nodes||[])) walk(r,id,0);
    center=[(min[0]+max[0])/2,(min[1]+max[1])/2,(min[2]+max[2])/2];
    radius=Math.max(Math.hypot(max[0]-min[0],max[1]-min[1],max[2]-min[2])*0.5,1e-4);
    tgt=[...center]; dist=(radius/Math.sin(0.366))*1.22;
    const h=radius*2.2, y=min[1]-radius*0.004, gv=[];
    for(let i=-6;i<=6;i++){ const o=(i/6)*h; gv.push(center[0]+o,y,center[2]-h,0,1,0,0,0, center[0]+o,y,center[2]+h,0,1,0,0,0, center[0]-h,y,center[2]+o,0,1,0,0,0, center[0]+h,y,center[2]+o,0,1,0,0,0); }
    gridBuf=gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER,gridBuf); gl.bufferData(gl.ARRAY_BUFFER,new Float32Array(gv),gl.STATIC_DRAW); gridCount=gv.length/8;
    statsEl.textContent = (tris>=1000?(tris/1000).toFixed(1)+"K":tris)+" tris";
    resize(); post({ type: "ready" });
  }
  resize(); post({ type: "boot" });
})();
</script>
</body>
</html>`;
}

async function writeBoundedGlbCacheFile(
  fileName: string,
  bytes: Uint8Array,
): Promise<string | null> {
  try {
    const { Directory, File, Paths } = await import("expo-file-system");
    const cacheDir = new Directory(Paths.cache, "glb-previews");
    if (!cacheDir.exists) {
      cacheDir.create({ intermediates: true, idempotent: true });
    }
    const sanitized = fileName.replace(/[^A-Za-z0-9._-]/gu, "_").replace(/^\.+/u, "");
    const safeName =
      sanitized.length > 0 && sanitized !== "." && sanitized !== ".." ? sanitized : "model.glb";
    const file = new File(cacheDir, safeName);
    file.write(bytes);

    // Prune older preview files so repeated model previews cannot fill device storage.
    const entries: Array<CachedGlbEntry> = [];
    for (const item of cacheDir.list()) {
      if (item instanceof File) {
        entries.push({
          name: item.name,
          sizeBytes: item.size ?? 0,
          modifiedAtMs: item.modificationTime ?? 0,
        });
      }
    }
    for (const staleName of planGlbCacheEviction({ entries, preserveName: safeName })) {
      try {
        new File(cacheDir, staleName).delete();
      } catch {
        // Ignore individual cache cleanup failures.
      }
    }
    return file.uri;
  } catch {
    return null;
  }
}

export function WorkspaceFileGlbPreview(props: {
  readonly uri: string | null;
  readonly fileName: string;
  readonly onRefresh?: () => Promise<void> | void;
}) {
  const isDark = useColorScheme() === "dark";
  const [phase, setPhase] = useState<MobileGlbPhase>({ kind: "waiting-url" });
  const [attemptEpoch, setAttemptEpoch] = useState(0);
  const [allowedLargeUri, setAllowedLargeUri] = useState<string | null>(null);
  const allowLarge = props.uri !== null && allowedLargeUri === props.uri;
  const [webViewBooted, setWebViewBooted] = useState(false);
  const [webViewError, setWebViewError] = useState<string | null>(null);
  const [sharing, setSharing] = useState(false);
  const webViewRef = useRef<WebView>(null);
  // Hold downloaded bytes outside React state and release them once the
  // WebView finishes uploading to GPU and the bounded cache copy exists.
  const bytesRef = useRef<Uint8Array | null>(null);
  const cachedFileUriRef = useRef<string | null>(null);
  const transferIdRef = useRef(0);
  const pushedTransferKeyRef = useRef<string | null>(null);

  const html = useMemo(() => buildMobileGlbViewerHtml(isDark), [isDark]);

  // Reset the boot handshake and transfer marker whenever the theme changes
  // (remounting the WebView) or we leave the ready phase so the freshly loaded
  // WebView always receives the GLB payload after posting "boot".
  useEffect(() => {
    setWebViewBooted(false);
    pushedTransferKeyRef.current = null;
  }, [isDark]);

  useEffect(() => {
    if (phase.kind !== "ready") {
      setWebViewBooted(false);
      pushedTransferKeyRef.current = null;
    }
  }, [phase.kind]);

  useEffect(() => {
    return () => {
      bytesRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (props.uri === null) {
      bytesRef.current = null;
      cachedFileUriRef.current = null;
      setPhase({ kind: "waiting-url" });
      return;
    }
    const controller = new AbortController();
    bytesRef.current = null;
    cachedFileUriRef.current = null;
    setWebViewError(null);
    setPhase({ kind: "downloading", progress: null });

    void (async () => {
      try {
        const downloaded = await downloadGlbAsset({
          url: props.uri!,
          signal: controller.signal,
          allowLarge,
          autoLoadMaxBytes: MOBILE_GLB_AUTO_LOAD_MAX_BYTES,
          skipCache: attemptEpoch > 0,
          // `expo/fetch` streams ReadableStream chunks natively on iOS/Android
          // so remote progress and oversized cancellation work without buffering.
          fetchImpl: expoFetch as unknown as typeof fetch,
          onProgress: (progress) => {
            if (!controller.signal.aborted) {
              setPhase({ kind: "downloading", progress });
            }
          },
        });
        if (controller.signal.aborted) return;
        // Validate container header + required extensions only; the WebView
        // performs the single geometry/texture upload to GPU.
        validateGlbHeader(downloaded.bytes);
        bytesRef.current = downloaded.bytes;
        cachedFileUriRef.current = await writeBoundedGlbCacheFile(props.fileName, downloaded.bytes);
        if (controller.signal.aborted) {
          bytesRef.current = null;
          return;
        }
        transferIdRef.current += 1;
        setPhase({
          kind: "ready",
          transferId: transferIdRef.current,
          byteLength: downloaded.bytes.byteLength,
        });
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof GlbDownloadError) {
          if (error.code === "aborted") return;
          if (error.code === "needs_confirmation" && error.totalBytes !== undefined) {
            setPhase({ kind: "confirm-large", totalBytes: error.totalBytes });
            return;
          }
          setPhase({
            kind: "error",
            title: error.code === "too_large" ? "Model too large" : "Unable to download GLB",
            detail: error.message,
            retryable: error.retryable || error.code === "unauthorized",
          });
          return;
        }
        if (error instanceof GlbParseError) {
          setPhase({
            kind: "error",
            title:
              error.code === "unsupported_extension"
                ? "Unsupported GLB extension"
                : "Could not read GLB",
            detail: error.message,
            retryable: error.code === "truncated",
          });
          return;
        }
        setPhase({
          kind: "error",
          title: "Unable to load GLB",
          detail: error instanceof Error ? error.message : "An unexpected error occurred.",
          retryable: true,
        });
      }
    })();

    return () => controller.abort();
  }, [allowLarge, attemptEpoch, props.fileName, props.uri]);

  useEffect(() => {
    if (!webViewBooted || phase.kind !== "ready" || !webViewRef.current) return;
    const transferKey = `${phase.transferId}:${isDark ? "dark" : "light"}`;
    if (pushedTransferKeyRef.current === transferKey) return;
    pushedTransferKeyRef.current = transferKey;

    let cancelled = false;
    void (async () => {
      let bytes = bytesRef.current;
      if (bytes === null && cachedFileUriRef.current !== null) {
        try {
          const { File } = await import("expo-file-system");
          bytes = await new File(cachedFileUriRef.current).bytes();
        } catch {
          bytes = null;
        }
      }
      if (cancelled || bytes === null || !webViewRef.current) return;
      webViewRef.current.injectJavaScript(`window.__sollaGlbStart(${bytes.byteLength});true;`);
      let chunkIndex = 0;
      for (const slice of iterGlbBase64Chunks(bytes, MOBILE_GLB_CHUNK_BYTES)) {
        if (cancelled || !webViewRef.current) return;
        webViewRef.current.injectJavaScript(
          `window.__sollaGlbChunk(${JSON.stringify(slice)});true;`,
        );
        chunkIndex += 1;
        if (chunkIndex % CHUNKS_PER_EVENT_LOOP_YIELD === 0) {
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        }
      }
      if (cancelled || !webViewRef.current) return;
      webViewRef.current.injectJavaScript("window.__sollaGlbCommit();true;");
    })();

    return () => {
      cancelled = true;
    };
  }, [isDark, phase, webViewBooted]);

  const handleRetry = useCallback(() => {
    pushedTransferKeyRef.current = null;
    bytesRef.current = null;
    setWebViewError(null);
    setAttemptEpoch((n) => n + 1);
    void props.onRefresh?.();
  }, [props]);

  const handleOpenInNativeViewer = useCallback(async () => {
    if (phase.kind !== "ready" || sharing) return;
    setSharing(true);
    try {
      const Sharing = await import("expo-sharing");
      let fileUri = cachedFileUriRef.current;
      if (fileUri === null && bytesRef.current !== null) {
        fileUri = await writeBoundedGlbCacheFile(props.fileName, bytesRef.current);
        cachedFileUriRef.current = fileUri;
      }
      if (fileUri === null) return;
      await Sharing.shareAsync(fileUri, {
        mimeType: "model/gltf-binary",
        UTI: "public.3d-content",
        dialogTitle: props.fileName,
      });
    } catch {
      // User dismissed or platform sharing unavailable.
    } finally {
      setSharing(false);
    }
  }, [phase.kind, props.fileName, sharing]);

  const handleWebMessage = useCallback((event: WebViewMessageEvent) => {
    try {
      const msg = JSON.parse(event.nativeEvent.data) as { type?: string; message?: string };
      if (msg.type === "boot") {
        setWebViewBooted(true);
      } else if (msg.type === "ready") {
        // Release the JS-heap copy once GPU buffers are uploaded and disk cache exists.
        if (cachedFileUriRef.current !== null) {
          bytesRef.current = null;
        }
      } else if (msg.type === "error") {
        setWebViewError(msg.message ?? "3D viewer failed to render.");
      }
    } catch {
      // Ignore malformed messages.
    }
  }, []);

  if (phase.kind === "waiting-url" || phase.kind === "downloading") {
    const progress = phase.kind === "downloading" ? phase.progress : null;
    const pct =
      progress?.totalBytes && progress.totalBytes > 0
        ? Math.min(100, Math.round((progress.loadedBytes / progress.totalBytes) * 100))
        : null;
    return (
      <View className="flex-1 items-center justify-center gap-3 bg-sheet px-6">
        <ActivityIndicator />
        <Text className="text-center text-sm font-t3-medium text-foreground">
          {phase.kind === "waiting-url"
            ? "Preparing GLB link…"
            : progress && progress.attempt > 1
              ? `${progress.resumed ? "Resuming" : "Retrying"} download (${progress.attempt}/${progress.maxAttempts})…`
              : `Downloading ${props.fileName}…`}
        </Text>
        {progress && progress.loadedBytes > 0 ? (
          <Text className="text-center text-xs text-foreground-muted">
            {formatGlbByteSize(progress.loadedBytes)}
            {progress.totalBytes ? ` / ${formatGlbByteSize(progress.totalBytes)}` : ""}
            {pct !== null ? ` (${pct}%)` : ""}
          </Text>
        ) : null}
      </View>
    );
  }

  if (phase.kind === "confirm-large") {
    return (
      <View className="flex-1 items-center justify-center bg-sheet px-6">
        <EmptyState
          title="Large 3D model"
          detail={`${props.fileName} is ${formatGlbByteSize(phase.totalBytes)}. Download it to view on this device?`}
          actionLabel={`Download (${formatGlbByteSize(phase.totalBytes)})`}
          onAction={() => setAllowedLargeUri(props.uri)}
        />
      </View>
    );
  }

  if (phase.kind === "error" || webViewError !== null) {
    return (
      <View className="flex-1 items-center justify-center bg-sheet px-6">
        <EmptyState
          title={
            webViewError
              ? "3D viewport unavailable"
              : phase.kind === "error"
                ? phase.title
                : "Unable to load GLB"
          }
          detail={webViewError ?? (phase.kind === "error" ? phase.detail : "")}
          actionLabel={
            webViewError || (phase.kind === "error" && phase.retryable) ? "Retry" : undefined
          }
          onAction={
            webViewError || (phase.kind === "error" && phase.retryable) ? handleRetry : undefined
          }
        />
      </View>
    );
  }

  return (
    <View className="relative flex-1 bg-sheet">
      <WebView
        key={isDark ? "dark" : "light"}
        ref={webViewRef}
        source={{ html }}
        originWhitelist={["about:blank"]}
        onShouldStartLoadWithRequest={(request) => request.url === "about:blank"}
        javaScriptEnabled
        scrollEnabled={false}
        bounces={false}
        onMessage={handleWebMessage}
        onError={(event) => {
          setWebViewError(event.nativeEvent.description || "3D preview failed to load.");
        }}
        style={{ flex: 1, backgroundColor: "transparent" }}
      />
      <Pressable
        accessibilityRole="button"
        disabled={sharing}
        onPress={() => void handleOpenInNativeViewer()}
        className="absolute right-3 top-3 min-h-11 justify-center rounded-full border border-border bg-card/90 px-4 py-2.5 active:opacity-75"
      >
        <Text className="text-xs font-t3-medium text-foreground">
          {sharing ? "Opening…" : "Quick Look / Share"}
        </Text>
      </Pressable>
    </View>
  );
}
