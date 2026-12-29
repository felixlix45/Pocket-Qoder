package com.pocketqoder.pairing

import android.content.Context
import android.content.SharedPreferences
import android.util.Base64
import androidx.test.core.app.ApplicationProvider
import com.pocketqoder.model.PairingConfig
import java.util.concurrent.Executors
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [30, 36])
class PairingStoreTest {

    private class JceAes256GcmCrypto : PairingCrypto {
        private var key: SecretKey = newKey()
        var deleteKeyCalls: Int = 0
        val encryptThreadNames = mutableListOf<String>()
        val encryptCallCount = mutableListOf<Int>()

        private fun newKey(): SecretKey {
            val generator = KeyGenerator.getInstance("AES")
            generator.init(256)
            return generator.generateKey()
        }

        override fun encrypt(plaintext: ByteArray): EncryptedBlob {
            encryptThreadNames.add(Thread.currentThread().name)
            encryptCallCount.add(1)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.ENCRYPT_MODE, key)
            val ct = cipher.doFinal(plaintext)
            return EncryptedBlob(cipher.iv.copyOf(), ct)
        }

        override fun decrypt(iv: ByteArray, ciphertext: ByteArray): ByteArray {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, iv))
            return cipher.doFinal(ciphertext)
        }

        override fun deleteKey() {
            deleteKeyCalls++
            key = newKey()
        }
    }

    private class CommitCountingPrefs(
        private val delegate: SharedPreferences,
        private val beforeCommit: ((SharedPreferences.Editor) -> Unit)? = null,
    ) : SharedPreferences by delegate {
        var commitCount = 0
        var lastCommitKeys: Set<String> = emptySet()

        override fun edit(): SharedPreferences.Editor {
            val inner = delegate.edit()
            val stagedKeys = LinkedHashSet<String>()
            var cleared = false
            return object : SharedPreferences.Editor {
                override fun putString(key: String, value: String?): SharedPreferences.Editor {
                    stagedKeys.add(key)
                    inner.putString(key, value)
                    return this
                }

                override fun putStringSet(key: String, values: MutableSet<String>?): SharedPreferences.Editor {
                    stagedKeys.add(key)
                    inner.putStringSet(key, values)
                    return this
                }

                override fun putInt(key: String, value: Int): SharedPreferences.Editor {
                    stagedKeys.add(key)
                    inner.putInt(key, value)
                    return this
                }

                override fun putLong(key: String, value: Long): SharedPreferences.Editor {
                    stagedKeys.add(key)
                    inner.putLong(key, value)
                    return this
                }

                override fun putFloat(key: String, value: Float): SharedPreferences.Editor {
                    stagedKeys.add(key)
                    inner.putFloat(key, value)
                    return this
                }

                override fun putBoolean(key: String, value: Boolean): SharedPreferences.Editor {
                    stagedKeys.add(key)
                    inner.putBoolean(key, value)
                    return this
                }

                override fun remove(key: String): SharedPreferences.Editor {
                    stagedKeys.add(key)
                    inner.remove(key)
                    return this
                }

                override fun clear(): SharedPreferences.Editor {
                    cleared = true
                    inner.clear()
                    return this
                }

                override fun commit(): Boolean {
                    if (beforeCommit != null) {
                        val pre = beforeCommit
                        pre(inner)
                    }
                    val ok = inner.commit()
                    if (ok) {
                        commitCount++
                        lastCommitKeys = if (cleared) {
                            emptySet()
                        } else {
                            stagedKeys.toSet()
                        }
                    }
                    return ok
                }

                override fun apply() {
                    inner.apply()
                }
            }
        }
    }

    private lateinit var context: Context
    private lateinit var realPrefs: SharedPreferences
    private lateinit var countingPrefs: CommitCountingPrefs
    private lateinit var crypto: JceAes256GcmCrypto
    private val executor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "test-pairing-io-thread")
    }
    private val ioDispatcher = executor.asCoroutineDispatcher()

    @Before
    fun setup() {
        context = ApplicationProvider.getApplicationContext()
        realPrefs = context.getSharedPreferences("pairing_test_${System.nanoTime()}", Context.MODE_PRIVATE)
        countingPrefs = CommitCountingPrefs(realPrefs)
        crypto = JceAes256GcmCrypto()
    }

    @After
    fun tearDown() {
        realPrefs.edit().clear().commit()
        executor.shutdownNow()
        ioDispatcher.close()
    }

    @Test
    fun `save persists atomic encrypted blob with random IV and loads roundtrip on IO thread`() = runBlocking {
        val store = EncryptedPairingStore(countingPrefs, crypto, ioDispatcher)
        val cfg = PairingConfig("ws://192.168.1.44:8787", "tokenSecretAbcd1234")

        store.save(cfg)
        assertEquals(1, countingPrefs.commitCount)
        assertEquals(setOf("iv", "blob"), countingPrefs.lastCommitKeys)
        assertTrue(crypto.encryptThreadNames.single().contains("test-pairing-io-thread"))

        val stored = realPrefs.all
        assertEquals(setOf("iv", "blob"), stored.keys)
        for ((_, v) in stored) {
            val str = v as String
            assertFalse(str.contains(cfg.token))
            assertFalse(str.contains("192.168.1.44"))
        }

        val loaded = store.load()
        assertEquals(cfg, loaded)

        val iv1 = Base64.decode(countingPrefs.getString("iv", null), Base64.NO_WRAP)
        store.save(cfg)
        val iv2 = Base64.decode(countingPrefs.getString("iv", null), Base64.NO_WRAP)
        assertTrue(!iv1.contentEquals(iv2))
    }

    @Test
    fun `tampered ciphertext or IV wipes prefs deletes key and forces repair`() = runBlocking {
        val store = EncryptedPairingStore(countingPrefs, crypto, ioDispatcher)
        val cfg = PairingConfig("wss://bridge.lan:8787", "tokSecret9999")
        store.save(cfg)
        assertNotNull(store.load())

        val origBlob = countingPrefs.getString("blob", null)!!
        val raw = Base64.decode(origBlob, Base64.NO_WRAP)
        raw[raw.size - 1] = (raw[raw.size - 1].toInt() xor 0x01).toByte()
        countingPrefs.edit().putString("blob", Base64.encodeToString(raw, Base64.NO_WRAP)).commit()

        assertNull(store.load())
        assertTrue(realPrefs.all.isEmpty())
        assertTrue(crypto.deleteKeyCalls >= 1)

        store.save(cfg)
        assertEquals(cfg, store.load())

        val ivRaw = Base64.decode(countingPrefs.getString("iv", null)!!, Base64.NO_WRAP)
        ivRaw[0] = (ivRaw[0].toInt() xor 0x40).toByte()
        countingPrefs.edit().putString("iv", Base64.encodeToString(ivRaw, Base64.NO_WRAP)).commit()
        assertNull(store.load())
        assertTrue(realPrefs.all.isEmpty())
    }

    @Test
    fun `corrupt base64 missing field invalid JSON or invalid url all wipe cleanly`() = runBlocking {
        val store = EncryptedPairingStore(countingPrefs, crypto, ioDispatcher)
        val cfg = PairingConfig("ws://192.168.1.10:8787", "tokAbcd123456")
        store.save(cfg)

        countingPrefs.edit().putString("blob", "%%%not-base64%%%").commit()
        assertNull(store.load())
        assertTrue(realPrefs.all.isEmpty())

        countingPrefs.edit().putString("iv", Base64.encodeToString(ByteArray(12), Base64.NO_WRAP)).commit()
        assertNull(store.load())
        assertTrue(realPrefs.all.isEmpty())

        val encrypted = crypto.encrypt("{\"url\":\"http://bad\",\"token\":\"tok\"}".toByteArray())
        countingPrefs.edit()
            .putString("iv", Base64.encodeToString(encrypted.iv, Base64.NO_WRAP))
            .putString("blob", Base64.encodeToString(encrypted.ciphertext, Base64.NO_WRAP))
            .commit()
        assertNull(store.load())
        assertTrue(realPrefs.all.isEmpty())
    }

    @Test
    fun `save rejects invalid config before encrypting and clear wipes everything`() = runBlocking {
        val store = EncryptedPairingStore(countingPrefs, crypto, ioDispatcher)
        try {
            store.save(PairingConfig("https://not-ws", "tok123"))
            org.junit.Assert.fail("Expected IllegalArgumentException")
        } catch (_: IllegalArgumentException) {
        }
        assertTrue(realPrefs.all.isEmpty())
        assertTrue(crypto.encryptCallCount.isEmpty())

        val cfg = PairingConfig("ws://10.0.0.2:8787", "tokXYZ98765")
        store.save(cfg)
        store.clear()
        assertTrue(realPrefs.all.isEmpty())
        assertTrue(crypto.deleteKeyCalls >= 1)
        assertNull(store.load())
    }
}
