// What the machine is, for the Models view. Every probe is best effort and time-limited (see run()).
import { readFile } from 'node:fs/promises'
import { availableParallelism, cpus, release } from 'node:os'
import type { SystemInfo } from '@shared/types'
import { run, tool, type GpuInfo } from './runtime.ts'

export type Machine = Pick<SystemInfo, 'os' | 'glibc' | 'chip' | 'cores' | 'gpu' | 'gpuMemGb'>

const clean = (s: string | null | undefined): string | null => s?.trim().replace(/\s+/g, ' ') || null

export function windowsName(osRelease: string): string {
  return Number(osRelease.split('.')[2]) >= 22000 ? 'Windows 11' : 'Windows 10'
}

export function linuxName(osReleaseFile: string | null): string {
  const pretty = /^PRETTY_NAME="?([^"\n]*)"?/m.exec(osReleaseFile ?? '')?.[1]
  return clean(pretty) ?? `Linux ${release()}`
}

/** `getconf GNU_LIBC_VERSION` → "2.39"; null for anything else (musl has no such key). */
export const glibcVersion = (out: string | null): string | null => /^glibc (\d+\.\d+)/.exec(out ?? '')?.[1] ?? null

async function osName(platform: NodeJS.Platform): Promise<string> {
  if (platform === 'darwin') {
    const v = clean(await run(tool('sw_vers'), ['-productVersion']))
    return v ? `macOS ${v}` : 'macOS'
  }
  if (platform === 'win32') return windowsName(release())
  if (platform === 'linux') return linuxName(await readFile('/etc/os-release', 'utf8').catch(() => null))
  return platform
}

export async function probeMachine(gpu: GpuInfo, platform = process.platform, arch = process.arch): Promise<Machine> {
  const [os, libc, brand, videoController] = await Promise.all([
    osName(platform),
    platform === 'linux' ? run(tool('getconf'), ['GNU_LIBC_VERSION']) : null,
    platform === 'darwin' ? run(tool('sysctl'), ['-n', 'machdep.cpu.brand_string']) : null,
    platform === 'win32' && !gpu.nvidia
      ? run(tool('powershell'), [
          '-NoProfile',
          '-Command',
          '(Get-CimInstance Win32_VideoController | Select -First 1).Name'
        ])
      : null
  ])
  const chip = clean(brand) ?? clean(cpus()[0]?.model) ?? 'Unknown'
  return {
    os,
    glibc: glibcVersion(libc),
    chip,
    cores: availableParallelism(),
    // Apple Silicon's GPU is part of the chip and shares its memory.
    gpu: platform === 'darwin' && arch === 'arm64' ? chip : (gpu.name ?? clean(videoController)),
    gpuMemGb: gpu.vramGb
  }
}
