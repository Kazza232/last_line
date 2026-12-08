// Loading binary assets. Some hosts only serve text and images, so if a binary file is
// not available this falls back to a base64 text copy of it at "<url>.txt".
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { RGBELoader } from 'three/addons/loaders/RGBELoader.js';

export async function fetchBinary(url) {
  try {
    const res = await fetch(url);
    if (res.ok) return await res.arrayBuffer();
  } catch (e) { /* try the text copy */ }
  const res = await fetch(url + '.txt');
  if (!res.ok) throw new Error('Could not load ' + url);
  const b64 = (await res.text()).trim(), raw = atob(b64), bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes.buffer;
}

/** A GLTFLoader whose loadAsync goes through fetchBinary. */
export function createGltfLoader() {
  const loader = new GLTFLoader();
  loader.loadAsync = async url => loader.parseAsync(await fetchBinary(url), url.slice(0, url.lastIndexOf('/') + 1));
  return loader;
}

/** Load a Radiance .hdr file as an equirectangular environment texture. */
export async function loadEnvironment(url) {
  const d = new RGBELoader().parse(await fetchBinary(url));
  const tex = new THREE.DataTexture(d.data, d.width, d.height, THREE.RGBAFormat, d.type);
  tex.colorSpace = THREE.LinearSRGBColorSpace;
  tex.minFilter = tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = false; tex.flipY = true;
  tex.mapping = THREE.EquirectangularReflectionMapping;
  tex.needsUpdate = true;
  return tex;
}
