import { randomUUID } from 'node:crypto'
import { open, rename, rm, symlink } from 'node:fs/promises'
import { dirname } from 'node:path'

export async function syncDirectory(path) {
  const directory = await open(path, 'r')
  try {
    await directory.sync()
  } finally {
    await directory.close()
  }
}

export async function replacePointer(path, target) {
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    await symlink(target, temporary)
    await rename(temporary, path)
    await syncDirectory(dirname(path))
  } finally {
    await rm(temporary, { force: true })
  }
}

export async function checkpoint(path, value) {
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    const file = await open(temporary, 'wx', 0o600)
    try {
      await file.writeFile(`${JSON.stringify(value, null, 2)}\n`)
      await file.sync()
    } finally {
      await file.close()
    }
    await rename(temporary, path)
    await syncDirectory(dirname(path))
  } finally {
    await rm(temporary, { force: true })
  }
}
