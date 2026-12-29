package com.pocketqoder.pairing

import android.content.Context
import android.content.SharedPreferences
import android.util.Base64
import com.pocketqoder.model.PairingConfig
import com.pocketqoder.model.PairingParser
import java.util.Arrays
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject

interface PairingStore {
    suspend fun load(): PairingConfig?
    suspend fun save(config: PairingConfig)
    suspend fun clear()
}

class EncryptedPairingStore(
    private val prefs: SharedPreferences,
    private val crypto: PairingCrypto,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
) : PairingStore {

    override suspend fun load(): PairingConfig? = withContext(ioDispatcher) {
        val ivB64 = prefs.getString(KEY_IV, null)
        val blobB64 = prefs.getString(KEY_BLOB, null)
        if (ivB64 == null && blobB64 == null) return@withContext null

        try {
            require(!ivB64.isNullOrEmpty() && !blobB64.isNullOrEmpty()) { "Incomplete pairing record" }
            val iv = Base64.decode(ivB64, Base64.NO_WRAP)
            val ciphertext = Base64.decode(blobB64, Base64.NO_WRAP)
            require(iv.isNotEmpty() && ciphertext.isNotEmpty()) { "Empty pairing record" }
            val plain = crypto.decrypt(iv, ciphertext)
            try {
                val json = JSONObject(String(plain, Charsets.UTF_8))
                val url = json.opt("url") as? String
                    ?: throw IllegalArgumentException("Stored url is not a string")
                val token = json.opt("token") as? String
                    ?: throw IllegalArgumentException("Stored token is not a string")
                PairingParser.validate(url, token)
            } finally {
                Arrays.fill(plain, 0.toByte())
            }
        } catch (t: Throwable) {
            if (t is CancellationException) throw t
            wipeInternal()
            null
        }
    }

    override suspend fun save(config: PairingConfig): Unit = withContext(ioDispatcher) {
        val validated = PairingParser.validate(config.url, config.token)
        val plain = JSONObject()
            .put("url", validated.url)
            .put("token", validated.token)
            .toString()
            .toByteArray(Charsets.UTF_8)
        try {
            val encrypted = crypto.encrypt(plain)
            check(
                prefs.edit()
                    .putString(KEY_IV, Base64.encodeToString(encrypted.iv, Base64.NO_WRAP))
                    .putString(KEY_BLOB, Base64.encodeToString(encrypted.ciphertext, Base64.NO_WRAP))
                    .commit(),
            ) { "Failed to persist pairing record" }
        } finally {
            Arrays.fill(plain, 0.toByte())
        }
    }

    override suspend fun clear(): Unit = withContext(ioDispatcher) {
        wipeInternal()
    }

    private fun wipeInternal() {
        prefs.edit().clear().commit()
        try {
            crypto.deleteKey()
        } catch (_: Exception) {
            // Preferences are already wiped; a stale key alias will be replaced on next save failure.
        }
    }

    companion object {
        const val PREFS_NAME = "pocketqoder_pairing_store_v1"
        private const val KEY_IV = "iv"
        private const val KEY_BLOB = "blob"

        fun create(context: Context): EncryptedPairingStore {
            val appContext = context.applicationContext ?: context
            return EncryptedPairingStore(
                prefs = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE),
                crypto = AndroidKeyStorePairingCrypto(),
            )
        }
    }
}
