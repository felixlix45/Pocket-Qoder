package com.pocketqoder.model

import java.io.ByteArrayOutputStream
import java.net.URI
import java.net.URISyntaxException

object PairingParser {
    private const val MAX_PAYLOAD_LENGTH = 4096
    private const val MAX_URL_LENGTH = 2048
    private const val MAX_TOKEN_LENGTH = 512

    fun parse(payload: String): PairingConfig {
        val trimmed = payload.trim()
        require(trimmed.isNotEmpty()) { "QR code is empty. Scan a Pocket Qoder pairing QR code." }
        require(trimmed.length <= MAX_PAYLOAD_LENGTH) { "Pairing QR code is too large." }
        require(!trimmed.any { it.isISOControl() }) { "Pairing link contains invalid control characters." }

        val schemeSep = trimmed.indexOf("://")
        require(schemeSep > 0 && trimmed.substring(0, schemeSep).equals("pocketqoder", ignoreCase = true)) {
            "Not a Pocket Qoder pairing QR code. Expected pocketqoder://pair?url=...&token=..."
        }

        val rest = trimmed.substring(schemeSep + 3)
        require('#' !in rest) { "Pairing link must not contain a # fragment." }
        val queryStart = rest.indexOf('?')
        val authority = if (queryStart >= 0) rest.substring(0, queryStart) else rest
        val rawQuery = if (queryStart >= 0) rest.substring(queryStart + 1) else null

        require(authority.equals("pair", ignoreCase = true)) {
            "Invalid pairing link address. Expected pocketqoder://pair with url and token parameters."
        }

        val params = parseQueryParams(rawQuery)
        val urlParam = params.firstOrNull { it.first == "url" }?.second
            ?: throw IllegalArgumentException("Pairing link is missing the bridge url parameter.")
        val tokenParam = params.firstOrNull { it.first == "token" }?.second
            ?: throw IllegalArgumentException("Pairing link is missing the pairing token parameter.")

        return validate(urlParam, tokenParam)
    }

    fun validate(url: String, token: String): PairingConfig {
        val cleanUrl = url.trim()
        val cleanToken = token.trim()

        require(cleanUrl.isNotEmpty()) { "Bridge address is required (for example ws://192.168.1.50:8787)." }
        require(cleanUrl.length <= MAX_URL_LENGTH) { "Bridge address is too long." }
        require(cleanUrl.none { it.isWhitespace() || it.isISOControl() }) {
            "Bridge address must not contain spaces or line breaks."
        }

        val uri = try {
            URI(cleanUrl)
        } catch (_: URISyntaxException) {
            throw IllegalArgumentException("Enter a valid bridge address such as ws://192.168.1.50:8787.")
        }

        val scheme = uri.scheme?.lowercase()
        require(scheme == "ws" || scheme == "wss") {
            "Bridge address must start with ws:// or wss://."
        }
        require(uri.rawUserInfo == null) {
            "Bridge address must not include a username or password (user info)."
        }
        require(uri.rawFragment == null) {
            "Bridge address must not include a # fragment."
        }
        require(!uri.host.isNullOrBlank()) {
            "Bridge address must include a valid host name or IP address."
        }
        require(!uri.rawAuthority.orEmpty().endsWith(":")) {
            "Bridge port must be between 1 and 65535."
        }
        val port = uri.port
        require(port == -1 || port in 1..65535) {
            "Bridge port must be between 1 and 65535."
        }

        val innerParams = parseQueryParams(uri.rawQuery)
        require(innerParams.none { it.first.equals("token", ignoreCase = true) }) {
            "Do not include token inside the bridge URL. Enter the token separately."
        }

        require(cleanToken.isNotEmpty()) { "Pairing token must not be blank." }
        require(cleanToken.length <= MAX_TOKEN_LENGTH) { "Pairing token is too long." }
        require(cleanToken.none { it.isWhitespace() || it.isISOControl() }) {
            "Pairing token must not contain spaces or line breaks."
        }

        return PairingConfig(url = cleanUrl, token = cleanToken)
    }

    private fun parseQueryParams(rawQuery: String?): List<Pair<String, String>> {
        if (rawQuery.isNullOrEmpty()) return emptyList()
        val result = ArrayList<Pair<String, String>>()
        val seen = HashSet<String>()
        for (segment in rawQuery.split('&')) {
            if (segment.isEmpty()) continue
            val eq = segment.indexOf('=')
            val rawKey = if (eq >= 0) segment.substring(0, eq) else segment
            val rawValue = if (eq >= 0) segment.substring(eq + 1) else ""
            val key = decodePercentOnce(rawKey)
            val value = decodePercentOnce(rawValue)
            if (key.isEmpty()) {
                throw IllegalArgumentException("Bridge address has an empty query parameter name.")
            }
            if (!seen.add(key)) {
                throw IllegalArgumentException(
                    if (key == "token") "Duplicate token parameters are not allowed."
                    else "Duplicate query parameter '$key' is not allowed.",
                )
            }
            result.add(key to value)
        }
        return result
    }

    private fun decodePercentOnce(raw: String): String {
        val out = ByteArrayOutputStream(raw.length)
        var i = 0
        while (i < raw.length) {
            if (raw[i] == '%') {
                if (i + 2 >= raw.length) {
                    throw IllegalArgumentException("Pairing link has malformed percent-encoding.")
                }
                val hi = Character.digit(raw[i + 1], 16)
                val lo = Character.digit(raw[i + 2], 16)
                if (hi < 0 || lo < 0) {
                    throw IllegalArgumentException("Pairing link has malformed percent-encoding.")
                }
                out.write((hi shl 4) or lo)
                i += 3
            } else {
                val start = i
                while (i < raw.length && raw[i] != '%') i++
                out.write(raw.substring(start, i).toByteArray(Charsets.UTF_8))
            }
        }
        val decoded = out.toString("UTF-8")
        if (decoded.any { it.isISOControl() }) {
            throw IllegalArgumentException("Pairing parameter contains invalid control characters.")
        }
        return decoded
    }
}
