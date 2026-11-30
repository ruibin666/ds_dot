package dev.personalagent.personal_agent_mobile

import android.system.Os
import java.io.BufferedInputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.InputStream
import java.util.zip.GZIPInputStream

/**
 * Minimal USTAR/PAX tar.gz extractor with path-traversal protection, permission preservation,
 * and symlink support for staging mobile kernel bundles and Linux rootfs layers.
 */
object TarExtractor {
    private const val BLOCK_SIZE = 512

    fun extractTarGz(archiveFile: File, targetDir: File) {
        targetDir.mkdirs()
        val canonicalRoot = targetDir.canonicalPath
        GZIPInputStream(BufferedInputStream(FileInputStream(archiveFile), 65536)).use { gz ->
            extractTarStream(gz, targetDir, canonicalRoot)
        }
    }

    private fun extractTarStream(input: InputStream, targetDir: File, canonicalRoot: String) {
        val header = ByteArray(BLOCK_SIZE)
        val buffer = ByteArray(65536)
        val hardLinks = mutableListOf<Pair<File, File>>()
        var pendingLongName: String? = null
        var pendingLongLink: String? = null

        while (true) {
            if (!readFully(input, header, BLOCK_SIZE)) break
            if (header.all { it == 0.toByte() }) break

            val rawName = parseString(header, 0, 100)
            val prefix = parseString(header, 345, 155)
            val entryName = pendingLongName ?: if (prefix.isNotEmpty()) "$prefix/$rawName" else rawName
            pendingLongName = null

            val mode = parseOctal(header, 100, 8).toInt()
            val size = parseOctal(header, 124, 12)
            val typeFlag = header[156].toInt().toChar()
            val linkName = pendingLongLink ?: parseString(header, 157, 100)
            pendingLongLink = null

            if (typeFlag == 'L' || typeFlag == 'K') {
                val bytes = readExactBytes(input, size)
                skipPadding(input, size)
                val text = String(bytes, Charsets.UTF_8).trimEnd('\u0000')
                if (typeFlag == 'L') pendingLongName = text else pendingLongLink = text
                continue
            }
            if (typeFlag == 'x' || typeFlag == 'g') {
                val bytes = readExactBytes(input, size)
                skipPadding(input, size)
                if (typeFlag == 'x') {
                    val pax = parsePaxHeaders(String(bytes, Charsets.UTF_8))
                    pax["path"]?.let { pendingLongName = it }
                    pax["linkpath"]?.let { pendingLongLink = it }
                }
                continue
            }

            val cleanName = entryName.trimStart('/').removePrefix("./")
            if (cleanName.isEmpty() || cleanName == ".") {
                skipBytes(input, size)
                skipPadding(input, size)
                continue
            }

            val outFile = File(targetDir, cleanName)
            val checkCanonical = if (typeFlag == '2' || typeFlag == '1' || typeFlag == '0' || typeFlag == '\u0000') {
                (outFile.parentFile ?: targetDir).canonicalPath
            } else {
                outFile.canonicalPath
            }
            if (checkCanonical != canonicalRoot && !checkCanonical.startsWith("$canonicalRoot${File.separator}")) {
                throw SecurityException("Tar entry escapes target directory: $entryName")
            }

            when (typeFlag) {
                '5' -> {
                    outFile.mkdirs()
                }
                '2' -> {
                    outFile.parentFile?.mkdirs()
                    java.nio.file.Files.deleteIfExists(outFile.toPath())
                    Os.symlink(linkName, outFile.path)
                }
                '1' -> {
                    val source = File(targetDir, linkName.removePrefix("./"))
                    require(source.canonicalPath.startsWith("$canonicalRoot${File.separator}")) { "Hard link escapes target directory" }
                    outFile.parentFile?.mkdirs()
                    java.nio.file.Files.deleteIfExists(outFile.toPath())
                    hardLinks.add(outFile to source)
                }
                '0', '\u0000' -> {
                    outFile.parentFile?.mkdirs()
                    java.nio.file.Files.deleteIfExists(outFile.toPath())
                    FileOutputStream(outFile).use { out ->
                        var remaining = size
                        while (remaining > 0) {
                            val toRead = minOf(remaining, buffer.size.toLong()).toInt()
                            val n = input.read(buffer, 0, toRead)
                            if (n < 0) throw IllegalStateException("Unexpected EOF in tar entry: $entryName")
                            out.write(buffer, 0, n)
                            remaining -= n
                        }
                    }
                    if ((mode and 0b001_001_001) != 0) {
                        outFile.setExecutable(true, false)
                    }
                }
                else -> {
                    skipBytes(input, size)
                }
            }
            skipPadding(input, size)
        }
        while (hardLinks.isNotEmpty()) {
            val ready = hardLinks.filter { java.nio.file.Files.exists(it.second.toPath()) }
            check(ready.isNotEmpty()) { "Unresolved hard links in archive" }
            for ((target, source) in ready) {
                // Android app SELinux policy can deny link(2); materialize tar hard links.
                java.nio.file.Files.copy(source.toPath(), target.toPath())
                if (source.canExecute()) target.setExecutable(true, false)
                hardLinks.remove(target to source)
            }
        }
    }

    private fun parsePaxHeaders(text: String): Map<String, String> {
        val result = mutableMapOf<String, String>()
        for (line in text.lineSequence()) {
            val space = line.indexOf(' ')
            if (space <= 0) continue
            val kv = line.substring(space + 1)
            val eq = kv.indexOf('=')
            if (eq <= 0) continue
            result[kv.substring(0, eq)] = kv.substring(eq + 1)
        }
        return result
    }

    private fun readFully(input: InputStream, buf: ByteArray, len: Int): Boolean {
        var offset = 0
        while (offset < len) {
            val n = input.read(buf, offset, len - offset)
            if (n < 0) return false
            offset += n
        }
        return true
    }

    private fun readExactBytes(input: InputStream, size: Long): ByteArray {
        val bytes = ByteArray(size.toInt())
        if (!readFully(input, bytes, bytes.size)) {
            throw IllegalStateException("Unexpected EOF reading tar metadata")
        }
        return bytes
    }

    private fun skipBytes(input: InputStream, count: Long) {
        var remaining = count
        val scratch = ByteArray(8192)
        while (remaining > 0) {
            val n = input.read(scratch, 0, minOf(remaining, scratch.size.toLong()).toInt())
            if (n < 0) break
            remaining -= n
        }
    }

    private fun skipPadding(input: InputStream, size: Long) {
        val rem = (size % BLOCK_SIZE).toInt()
        if (rem != 0) skipBytes(input, (BLOCK_SIZE - rem).toLong())
    }

    private fun parseString(buf: ByteArray, offset: Int, len: Int): String {
        var end = offset
        val limit = offset + len
        while (end < limit && buf[end] != 0.toByte()) end++
        return String(buf, offset, end - offset, Charsets.UTF_8)
    }

    private fun parseOctal(buf: ByteArray, offset: Int, len: Int): Long {
        val str = parseString(buf, offset, len).trim()
        if (str.isEmpty()) return 0L
        return str.toLongOrNull(8) ?: 0L
    }
}
