package dev.personalagent.personal_agent_mobile

import android.os.Process as AndroidProcess
import java.io.File

/**
 * Reaps orphaned PRoot / Node / Bash child processes owned by this app UID and prunes
 * stale `proot-<pid>-*` temporary directories left behind by crashed runs.
 */
object RuntimeProcessCleanup {
    private val PROOT_TMP_NAME = Regex("""proot-([1-9][0-9]*)-[A-Za-z0-9]+""")

    fun reapStrayProcesses(rootfsPath: String, kernelPath: String): Int {
        val myPid = AndroidProcess.myPid()
        val myUid = AndroidProcess.myUid()
        val targets = mutableListOf<Int>()

        File("/proc").listFiles()?.forEach { entry ->
            val pid = entry.name.toIntOrNull() ?: return@forEach
            if (pid == myPid) return@forEach
            if (readProcessUid(entry) != myUid) return@forEach
            val cmdline = runCatching { File(entry, "cmdline").readText() }.getOrNull() ?: return@forEach
            if (cmdline.contains(rootfsPath) || cmdline.contains(kernelPath) || cmdline.contains("/opt/dsh-kernel")) {
                targets.add(pid)
            }
        }

        if (targets.isEmpty()) return 0
        for (pid in targets) {
            runCatching { android.system.Os.kill(pid, 15) } // SIGTERM
        }
        Thread.sleep(250)
        for (pid in targets) {
            if (File("/proc/$pid").exists()) {
                runCatching { android.system.Os.kill(pid, 9) } // SIGKILL
            }
        }
        return targets.size
    }

    fun pruneStaleTempDirs(prootTmpDir: File): Int {
        if (!prootTmpDir.isDirectory) return 0
        var removed = 0
        prootTmpDir.listFiles()?.forEach { entry ->
            val pid = PROOT_TMP_NAME.matchEntire(entry.name)?.groupValues?.get(1)?.toIntOrNull() ?: return@forEach
            if (!File("/proc/$pid").exists()) {
                if (entry.deleteRecursively()) removed++
            }
        }
        return removed
    }

    private fun readProcessUid(procDir: File): Int? {
        return runCatching {
            File(procDir, "status").useLines { lines ->
                lines.firstOrNull { it.startsWith("Uid:") }
                    ?.substringAfter("Uid:")
                    ?.trim()
                    ?.split('\t', ' ')
                    ?.firstOrNull()
                    ?.toIntOrNull()
            }
        }.getOrNull()
    }
}
