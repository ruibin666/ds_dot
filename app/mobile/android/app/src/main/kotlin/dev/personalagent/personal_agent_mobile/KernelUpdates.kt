package dev.personalagent.personal_agent_mobile

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import android.util.Base64
import org.json.JSONObject
import java.io.File
import java.nio.file.Files
import java.nio.file.SimpleFileVisitor
import java.nio.file.FileVisitResult
import java.nio.file.Path
import java.nio.file.attribute.BasicFileAttributes
import java.security.KeyFactory
import java.security.KeyStore
import java.security.Signature
import java.security.spec.X509EncodedKeySpec
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** Host-owned release trust, credentials and recoverable kernel slot switch. */
object KernelUpdates {
    private fun root(context: Context) = File(context.filesDir, "kernel").apply { mkdirs() }
    private fun journal(context: Context) = File(root(context), "update.json")
    private fun write(file: File, value: JSONObject) {
        val atomic = AtomicFile(file)
        val stream = atomic.startWrite()
        try {
            stream.write(value.toString().toByteArray(Charsets.UTF_8))
            atomic.finishWrite(stream)
        } catch (e: Exception) { atomic.failWrite(stream); throw e }
    }
    private fun read(file: File) = if (file.exists()) JSONObject(AtomicFile(file).readFully().toString(Charsets.UTF_8)) else JSONObject()
    private fun tokenFile(context: Context) = File(context.noBackupFilesDir, "release-token.json")
    private fun tokenKey(alias: String = "pa-release-token"): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getKey(alias, null) as? SecretKey)?.let { return it }
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply {
            init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build())
        }.generateKey()
    }
    fun settings(context: Context): Map<String, Any> {
        val prefs = context.getSharedPreferences("kernel-updates", Context.MODE_PRIVATE)
        return mapOf("repo" to prefs.getString("repo", "ruibin666/ds_dot").orEmpty(), "channel" to prefs.getString("channel", "beta").orEmpty(),
            "mirror" to prefs.getString("mirror", "").orEmpty(), "has_token" to tokenFile(context).exists())
    }
    fun saveSettings(context: Context, repo: String, channel: String, mirror: String, token: String?, clear: Boolean) {
        require(repo.matches(Regex("[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+"))) { AppStrings.text("请输入 owner/repo", "Enter owner/repo") }
        require(channel == "stable" || channel == "beta")
        require(mirror.isEmpty() || (java.net.URI(mirror).scheme == "https" && java.net.URI(mirror).userInfo == null)) { AppStrings.text("镜像源需要 HTTPS", "Mirror requires HTTPS") }
        val prefs = context.getSharedPreferences("kernel-updates", Context.MODE_PRIVATE)
        if (clear || prefs.getString("repo", "") != repo) tokenFile(context).delete()
        if (!token.isNullOrBlank()) {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, tokenKey()) }
            write(tokenFile(context), JSONObject().put("iv", Base64.encodeToString(cipher.iv, Base64.NO_WRAP))
                .put("ciphertext", Base64.encodeToString(cipher.doFinal(token.toByteArray()), Base64.NO_WRAP)))
        }
        prefs.edit().putString("repo", repo).putString("channel", channel).putString("mirror", mirror).commit()
    }
    fun token(context: Context): String {
        if (!tokenFile(context).exists()) return ""
        val value = read(tokenFile(context))
        val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply {
            init(Cipher.DECRYPT_MODE, tokenKey(), GCMParameterSpec(128, Base64.decode(value.getString("iv"), Base64.DEFAULT)))
        }
        return cipher.doFinal(Base64.decode(value.getString("ciphertext"), Base64.DEFAULT)).toString(Charsets.UTF_8)
    }
    fun onboardingDraft(context: Context, value: String? = null, clear: Boolean = false): String {
        val file = File(context.noBackupFilesDir, "onboarding-draft.json")
        if (clear) { file.delete(); return "{}" }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        if (value != null) {
            cipher.init(Cipher.ENCRYPT_MODE, tokenKey("pa-onboarding"))
            write(file, JSONObject().put("iv", Base64.encodeToString(cipher.iv, Base64.NO_WRAP))
                .put("ciphertext", Base64.encodeToString(cipher.doFinal(value.toByteArray(Charsets.UTF_8)), Base64.NO_WRAP)))
            return value
        }
        if (!file.exists()) return "{}"
        val saved = read(file)
        cipher.init(Cipher.DECRYPT_MODE, tokenKey("pa-onboarding"), GCMParameterSpec(128, Base64.decode(saved.getString("iv"), Base64.DEFAULT)))
        return cipher.doFinal(Base64.decode(saved.getString("ciphertext"), Base64.DEFAULT)).toString(Charsets.UTF_8)
    }
    fun verify(context: Context, envelope: String): String {
        val signed = JSONObject(envelope)
        require(signed.getString("algorithm") == "RSA-SHA256") { AppStrings.text("不支持的发布签名", "Unsupported release signature") }
        val keys = JSONObject(context.assets.open("release-keys.json").bufferedReader().use { it.readText() })
        val encodedKey = keys.getString(signed.getString("key_id"))
        val key = KeyFactory.getInstance("RSA").generatePublic(X509EncodedKeySpec(Base64.decode(encodedKey, Base64.DEFAULT)))
        val payload = Base64.decode(signed.getString("payload"), Base64.DEFAULT)
        val signature = Signature.getInstance("SHA256withRSA").apply { initVerify(key); update(payload) }
        require(signature.verify(Base64.decode(signed.getString("signature"), Base64.DEFAULT))) { AppStrings.text("发布签名校验失败", "Release signature verification failed") }
        return payload.toString(Charsets.UTF_8)
    }
    private fun removeTree(file: File) {
        if (!Files.exists(file.toPath(), java.nio.file.LinkOption.NOFOLLOW_LINKS)) return
        Files.walkFileTree(file.toPath(), object : SimpleFileVisitor<Path>() {
            override fun visitFile(path: Path, attrs: BasicFileAttributes): FileVisitResult { Files.delete(path); return FileVisitResult.CONTINUE }
            override fun postVisitDirectory(path: Path, error: java.io.IOException?): FileVisitResult {
                if (error != null) throw error
                Files.delete(path); return FileVisitResult.CONTINUE
            }
        })
    }
    fun stageDesktop(context: Context, stagingPath: String) {
        val dir = File(context.filesDir, "rootfs")
        val staging = File(stagingPath)
        require(staging.parentFile?.canonicalPath == dir.canonicalPath && staging.name.startsWith("staging-"))
        require(!journal(context).exists()) { AppStrings.text("上次更新尚未恢复", "Previous update has not been recovered") }
        removeTree(staging)
        val process = ProcessBuilder("/system/bin/cp", "-a", ".", "../${staging.name}")
            .directory(File(dir, "current")).redirectErrorStream(true).start()
        val message = process.inputStream.bufferedReader().readText()
        val exit = process.waitFor()
        check(exit == 0) { AppStrings.text("无法准备桌面环境（$exit）：$message", "Could not prepare desktop ($exit): $message") }
    }
    @Synchronized fun activate(context: Context, stagingPath: String, version: String, sequence: Long, dataEpoch: Int, wasRunning: Boolean, slot: String = "kernel", previousProfile: String = "linux-cli", baseRootfs: Boolean = false) {
        require(!journal(context).exists()) { AppStrings.text("上次更新尚未恢复", "Previous update has not been recovered") }
        require(slot == "kernel" || slot == "rootfs")
        val dir = File(context.filesDir, slot)
        val staging = File(stagingPath)
        require(staging.parentFile?.canonicalPath == dir.canonicalPath && staging.name.startsWith("staging-"))
        if (slot == "kernel") {
            require(File(staging, "dsh-cli/bin/ds-dot").isFile)
            val meta = read(File(staging, "kernel-meta.json"))
            require(meta.getString("kernel_version") == version && meta.getInt("data_epoch") == dataEpoch)
        } else if (baseRootfs) {
            for (entry in listOf("usr/local/bin/node", "bin/sh")) require(File(staging, entry).isFile)
        } else {
            val meta = read(File(staging, "pa-desktop-meta.json"))
            require(meta.getString("version") == version && meta.getString("platform") == "linux-arm64")
            for (entry in listOf("usr/bin/xfce4-session", "usr/bin/epiphany", "usr/bin/Xtigervnc")) require(File(staging, entry).isFile)
        }
        val versionFile = if (slot == "kernel" || baseRootfs) "version.txt" else "overlay-xfce4-desktop.txt"
        val current = File(dir, "current")
        val backup = File(dir, "backup-$sequence")
        require(!backup.exists()) { AppStrings.text("更新备份已存在", "Update backup already exists") }
        val state = JSONObject().put("version", version).put("sequence", sequence).put("data_epoch", dataEpoch)
            .put("staging", staging.name).put("backup", backup.name).put("had_current", current.exists())
            .put("base_rootfs", baseRootfs).put("slot", slot).put("version_file", versionFile).put("previous_profile", previousProfile)
            .put("old_version", File(dir, versionFile).takeIf { it.exists() }?.readText()?.trim() ?: "")
            .put("phase", "prepared").put("attempted", false).put("was_running", wasRunning)
        write(journal(context), state)
        try {
            if (current.exists()) check(current.renameTo(backup)) { AppStrings.text("无法保留旧内核", "Could not preserve the old runtime") }
            check(staging.renameTo(current)) { AppStrings.text("无法切换新内核", "Could not activate the new runtime") }
            state.put("phase", if (baseRootfs) "confirmed" else "trial")
            write(journal(context), state)
            if (baseRootfs) finishCommit(context, state)
        } catch (e: Exception) { rollback(context); throw e }
    }
    @Synchronized fun pending(context: Context): JSONObject? =
        if (journal(context).exists()) read(journal(context)) else null

    /** Called before every native service launch, including sticky restarts. */
    @Synchronized fun beforeLaunch(context: Context) {
        if (!journal(context).exists()) return
        val state = read(journal(context))
        if (state.getString("phase") == "confirmed") { finishCommit(context, state); return }
        if (state.getString("phase") == "prepared" || state.getBoolean("attempted")) {
            rollback(context)
        } else {
            state.put("attempted", true)
            write(journal(context), state)
        }
    }
    @Synchronized fun confirm(context: Context, version: String) {
        val state = read(journal(context))
        require(state.getString("version") == version && state.getBoolean("attempted"))
        state.put("phase", "confirmed")
        write(journal(context), state)
        finishCommit(context, state)
    }
    private fun finishCommit(context: Context, state: JSONObject) {
        val dir = File(context.filesDir, state.optString("slot", "kernel"))
        write(File(dir, "installed-release.json"), state)
        File(dir, state.optString("version_file", "version.txt")).writeText(state.getString("version") + "\n")
        val backup = File(dir, state.getString("backup"))
        if (backup.exists()) {
            removeTree(File(dir, "previous"))
            check(backup.renameTo(File(dir, "previous")))
        }
        AtomicFile(journal(context)).delete()
    }
    @Synchronized fun rollback(context: Context) {
        if (!journal(context).exists()) return
        val state = read(journal(context))
        val dir = File(context.filesDir, state.optString("slot", "kernel"))
        if (state.getString("phase") == "confirmed") { finishCommit(context, state); return }
        val backup = File(dir, state.getString("backup"))
        val current = File(dir, "current")
        if (backup.exists()) {
            removeTree(current)
            check(backup.renameTo(current)) { AppStrings.text("无法恢复旧内核", "Could not restore the old runtime") }
        } else if (!state.getBoolean("had_current")) {
            removeTree(current)
        }
        File(dir, state.optString("version_file", "version.txt")).writeText(state.getString("old_version") + "\n")
        removeTree(File(dir, state.getString("staging")))
        AtomicFile(journal(context)).delete()
    }
}
