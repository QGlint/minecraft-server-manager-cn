// @ts-nocheck - dynamic Docker/NBT/HTTP-JSON interop; not yet under checkJs (incremental typing).
'use strict';

// Image management: ensure-pulled with progress, and digest comparison for
// "image update available" checks.

const { getDocker } = require('./connect');
const config = require('../config');

// Overridable via MC_IMAGE_REPO for a private mirror / air-gapped registry.
const IMAGE_REPO = config.mcImageRepo;
const GHCR_REPO = 'ghcr.io/itzg/minecraft-server';
const DAO_REPO = 'docker.m.daocloud.io/itzg/minecraft-server';

function imageSource() {
  const source = require('../services/settings').get('downloadSource')?.image || { mode: 'auto' };
  const fixed = process.env.MC_IMAGE_REPO?.trim();
  const regional = process.env.MC_IMAGE_REPO_CN?.trim();
  if (fixed) return { ...source, repo: fixed, fixed: true };
  if (source.mode === 'custom') return { ...source, repo: source.registry + '/itzg/minecraft-server' };
  if (source.mode === 'ghcr') return { ...source, repo: GHCR_REPO };
  if (source.mode === 'daocloud') return { ...source, repo: DAO_REPO };
  if (source.mode === 'auto' && require('../services/downloads/sources').policy().domestic)
    return { ...source, repo: regional || DAO_REPO, fallback: !regional };
  return { ...source, repo: IMAGE_REPO };
}

function imageRef(javaTag) {
  return `${imageSource().repo}:${javaTag || 'latest'}`;
}

// Only automatic DaoCloud selection may fall back. Never redirect a private
// registry or operator pin, or tag third-party content as a Docker Hub image.
function candidates(ref) {
  if (!ref.startsWith(DAO_REPO + ':') || !imageSource().fallback) return [ref];
  const tag = ref.slice(DAO_REPO.length);
  return [ref, GHCR_REPO + tag, IMAGE_REPO + tag];
}

async function imageExists(ref) {
  try {
    await getDocker().getImage(ref).inspect();
    return true;
  } catch (err) {
    if (err.statusCode === 404) return false;
    throw err;
  }
}

/**
 * Pull an image, invoking onProgress({status, layers, done}) as layers move.
 * Resolves when the pull completes.
 */
function pullFrom(ref, onProgress = () => {}) {
  const docker = getDocker();
  return new Promise((resolve, reject) => {
    docker.pull(ref, (err, stream) => {
      if (err) return reject(err);
      const layers = new Map();
      docker.modem.followProgress(
        stream,
        (doneErr) => (doneErr ? reject(doneErr) : resolve()),
        (evt) => {
          if (evt.id && evt.progressDetail) layers.set(evt.id, evt.progressDetail);
          let current = 0;
          let total = 0;
          for (const d of layers.values()) {
            current += d.current || 0;
            total += d.total || 0;
          }
          onProgress({ status: evt.status || '', current, total });
        }
      );
    });
  });
}

async function pullImage(ref, onProgress) {
  const refs = candidates(ref);
  for (const [index, target] of refs.entries()) {
    try {
      await pullFrom(target, onProgress);
      return target;
    } catch (err) {
      const fallback = refs[index + 1];
      if (!fallback) throw err;
      require('../logger')('images').warn('Game image pull failed. Trying next registry.', { target, fallback });
      onProgress?.({ fallback, current: 0, total: 0 });
    }
  }
}

async function cachedImage(ref) {
  for (const candidate of candidates(ref)) {
    if (await imageExists(candidate)) return candidate;
  }
}

async function localRef(ref) {
  if (!ref.startsWith(DAO_REPO + ':')) return ref;
  return (await cachedImage(ref)) || ref;
}

async function ensureImage(ref, onProgress) {
  return (await cachedImage(ref)) || pullImage(ref, onProgress);
}

/**
 * Local image ID for update comparison. Unlike RepoDigests (which can be
 * absent for images pulled through some mirrors, or multiple for
 * multi-registry tags), the image ID is always present and is exactly what a
 * container's own `inspect().Image` field records - the direct, authoritative
 * way to tell whether a given container is running a stale image.
 */
async function imageId(ref) {
  try {
    const info = await getDocker()
      .getImage(await localRef(ref))
      .inspect();
    return info.Id || null;
  } catch {
    return null;
  }
}

module.exports = { IMAGE_REPO, imageSource, imageRef, localRef, imageExists, pullImage, ensureImage, imageId };
