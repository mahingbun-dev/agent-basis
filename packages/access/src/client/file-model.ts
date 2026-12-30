/** 文件页的路径均来自宿主。只接受当前根内、逐段无歧义的相对路径。 */
export interface FileEntry {
  path: string
  kind: 'file' | 'directory'
}
export interface FileClip extends FileEntry {
  mode: 'copy' | 'move'
}

export function relativePath(root: string, absolute: string): string | undefined {
  const base = root.replace(/\/+$/u, '')
  if (!root.startsWith('/') || !absolute.startsWith(base + '/')) return undefined
  const path = absolute.slice(base.length + 1)
  if (/[\\\0]/u.test(path) || path.split('/').some(part => !part || part === '.' || part === '..')) return undefined
  return path
}

export function parentDir(path: string): string {
  return path.slice(0, Math.max(0, path.lastIndexOf('/')))
}

export function targetDir(entry?: FileEntry): string {
  if (!entry) return ''
  return entry.kind === 'directory' ? entry.path : parentDir(entry.path)
}

export function transferProblem(clip: FileClip, dir: string): string | undefined {
  if (clip.kind === 'directory' && (dir === clip.path || dir.startsWith(clip.path + '/'))) {
    return '无法将文件夹放入自身或其子目录'
  }
  if (clip.mode === 'move' && parentDir(clip.path) === dir) return '已在目标目录中'
  return undefined
}
