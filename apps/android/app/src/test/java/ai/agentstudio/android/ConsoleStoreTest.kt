package ai.agentstudio.android

import android.content.SharedPreferences
import ai.agentstudio.android.data.ConsoleStore
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.security.GeneralSecurityException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** Kernel acceptance (I23, Q24): Keystore master-key self-heal & synchronized ConsoleStore RMW. */
class ConsoleStoreTest {
    private class InMemoryPrefs : SharedPreferences {
        private val map = ConcurrentHashMap<String, Any>()

        override fun getAll(): MutableMap<String, *> = HashMap(map)
        override fun getString(key: String?, defValue: String?): String? =
            if (key == null) defValue else map[key] as? String ?: defValue

        override fun getStringSet(key: String?, defValues: MutableSet<String>?): MutableSet<String>? =
            if (key == null) defValues else (map[key] as? Set<*>)?.mapNotNull { it as? String }?.toMutableSet() ?: defValues

        override fun getInt(key: String?, defValue: Int): Int =
            if (key == null) defValue else map[key] as? Int ?: defValue

        override fun getLong(key: String?, defValue: Long): Long =
            if (key == null) defValue else map[key] as? Long ?: defValue

        override fun getFloat(key: String?, defValue: Float): Float =
            if (key == null) defValue else map[key] as? Float ?: defValue

        override fun getBoolean(key: String?, defValue: Boolean): Boolean =
            if (key == null) defValue else map[key] as? Boolean ?: defValue

        override fun contains(key: String?): Boolean = key != null && map.containsKey(key)

        override fun edit(): SharedPreferences.Editor = object : SharedPreferences.Editor {
            private val updates = LinkedHashMap<String, Any?>()
            private var clearAll = false

            override fun putString(key: String?, value: String?): SharedPreferences.Editor = apply {
                if (key != null) updates[key] = value
            }

            override fun putStringSet(key: String?, values: MutableSet<String>?): SharedPreferences.Editor = apply {
                if (key != null) updates[key] = values?.toSet()
            }

            override fun putInt(key: String?, value: Int): SharedPreferences.Editor = apply {
                if (key != null) updates[key] = value
            }

            override fun putLong(key: String?, value: Long): SharedPreferences.Editor = apply {
                if (key != null) updates[key] = value
            }

            override fun putFloat(key: String?, value: Float): SharedPreferences.Editor = apply {
                if (key != null) updates[key] = value
            }

            override fun putBoolean(key: String?, value: Boolean): SharedPreferences.Editor = apply {
                if (key != null) updates[key] = value
            }

            override fun remove(key: String?): SharedPreferences.Editor = apply {
                if (key != null) updates[key] = null
            }

            override fun clear(): SharedPreferences.Editor = apply {
                clearAll = true
                updates.clear()
            }

            override fun commit(): Boolean {
                apply()
                return true
            }

            override fun apply() {
                if (clearAll) map.clear()
                for ((k, v) in updates) {
                    if (v == null) map.remove(k) else map[k] = v
                }
            }
        }

        override fun registerOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) = Unit
        override fun unregisterOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) = Unit
    }

    @Test
    fun selfHealDeletesPrefsAndCorruptedMasterKeyBeforeRetrying() {
        val events = mutableListOf<String>()
        var attempts = 0
        val recovered = ConsoleStore.recoverEncryptedPrefs(
            createOnce = {
                attempts += 1
                if (attempts == 1) throw GeneralSecurityException("AEADBadTagException simulated")
                InMemoryPrefs()
            },
            deletePrefs = { events += "delete_prefs" },
            deleteMasterKey = { events += "delete_master_key" },
            onRecover = { events += "recover:${it.javaClass.simpleName}" },
        )

        assertNotNull(recovered)
        assertEquals(2, attempts)
        assertEquals(
            listOf("recover:GeneralSecurityException", "delete_prefs", "delete_master_key"),
            events,
        )
    }

    @Test
    fun concurrentMutatorsPreserveAllProfilesWithoutLostUpdates() {
        val prefs = InMemoryPrefs()
        val store = ConsoleStore(prefs)
        val threadCount = 8
        val pool = Executors.newFixedThreadPool(threadCount)
        val ready = CountDownLatch(threadCount)
        val start = CountDownLatch(1)
        val done = CountDownLatch(threadCount)
        val errors = ConcurrentHashMap<Int, Throwable>()

        try {
            for (i in 0 until threadCount) {
                pool.submit {
                    ready.countDown()
                    start.await(5, TimeUnit.SECONDS)
                    try {
                        val p = store.upsertConsole(
                            name = "Console-$i",
                            origin = "https://c$i.example.com",
                            token = "tok_$i",
                            requireBiometric = true,
                        )
                        store.setBiometricRequired(p.id, i % 2 == 0)
                        if (i == 0) store.setBackgroundMonitorEnabled(false)
                    } catch (t: Throwable) {
                        errors[i] = t
                    } finally {
                        done.countDown()
                    }
                }
            }
            assertTrue(ready.await(5, TimeUnit.SECONDS))
            start.countDown()
            assertTrue(done.await(10, TimeUnit.SECONDS))
            assertTrue("Unexpected concurrent errors: $errors", errors.isEmpty())

            val state = store.state.value
            assertEquals(threadCount, state.profiles.size)
            assertEquals(false, state.backgroundMonitorEnabled)

            val reloaded = ConsoleStore(prefs).state.value
            assertEquals(threadCount, reloaded.profiles.size)
            for (i in 0 until threadCount) {
                val matched = reloaded.profiles.firstOrNull { it.origin == "https://c$i.example.com" }
                assertNotNull("Missing profile $i after concurrent writes", matched)
                assertEquals(i % 2 == 0, matched!!.requireBiometricForApprovals)
            }
        } finally {
            pool.shutdownNow()
        }
    }
}
