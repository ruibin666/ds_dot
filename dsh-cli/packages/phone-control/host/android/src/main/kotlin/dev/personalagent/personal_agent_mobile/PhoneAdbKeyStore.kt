package dev.personalagent.personal_agent_mobile

import android.content.Context
import android.system.Os
import org.bouncycastle.cert.jcajce.JcaX509CertificateConverter
import org.bouncycastle.cert.jcajce.JcaX509v3CertificateBuilder
import org.bouncycastle.operator.jcajce.JcaContentSignerBuilder
import java.io.File
import java.math.BigInteger
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.PrivateKey
import java.security.cert.Certificate
import java.security.cert.CertificateFactory
import java.security.spec.PKCS8EncodedKeySpec
import java.util.Date
import javax.security.auth.x500.X500Principal

/**
 * Persistent RSA-2048 + self-signed X.509 identity for built-in Self-ADB
 * wireless debugging pairing (0600 inside app-private filesDir).
 */
class PhoneAdbKeyStore(context: Context) {
    private val dir = File(context.filesDir, "phone-adb").apply { mkdirs() }
    private val keyFile = File(dir, "adbkey.pk8")
    private val certFile = File(dir, "adbkey.crt")

    @Volatile private var cached: Pair<PrivateKey, Certificate>? = null

    @Synchronized
    fun privateKey(): PrivateKey = load().first

    @Synchronized
    fun certificate(): Certificate = load().second

    private fun load(): Pair<PrivateKey, Certificate> {
        cached?.let { return it }
        val pair = if (keyFile.isFile && certFile.isFile) read() else generate()
        cached = pair
        return pair
    }

    private fun read(): Pair<PrivateKey, Certificate> {
        val key = KeyFactory.getInstance("RSA").generatePrivate(PKCS8EncodedKeySpec(keyFile.readBytes()))
        val cert = certFile.inputStream().use { CertificateFactory.getInstance("X.509").generateCertificate(it) }
        return key to cert
    }

    private fun generate(): Pair<PrivateKey, Certificate> {
        val kp = KeyPairGenerator.getInstance("RSA").apply { initialize(2048) }.generateKeyPair()
        val now = System.currentTimeMillis()
        val subject = X500Principal("CN=pa-embedded")
        val builder = JcaX509v3CertificateBuilder(
            subject,
            BigInteger.valueOf(now),
            Date(now - 60_000L),
            Date(now + 30L * 365 * 24 * 3600 * 1000),
            subject,
            kp.public,
        )
        val signer = JcaContentSignerBuilder("SHA256withRSA").build(kp.private)
        val cert = JcaX509CertificateConverter().getCertificate(builder.build(signer))
        keyFile.writeBytes(PKCS8EncodedKeySpec(kp.private.encoded).encoded)
        certFile.writeBytes(cert.encoded)
        runCatching {
            Os.chmod(keyFile.path, 0x180) // 0600
            Os.chmod(certFile.path, 0x180)
        }
        return kp.private to cert
    }
}
