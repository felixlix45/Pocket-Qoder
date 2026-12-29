package com.pocketqoder.net

import java.util.concurrent.TimeUnit
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener

data class WsRequest(val url: String, val token: String) {
    override fun toString(): String = "WsRequest(url=$url, token=<redacted>)"
}

interface WsConnection {
    fun send(text: String): Boolean
    fun close(code: Int, reason: String): Boolean
    fun cancel()
    fun queueSize(): Long
}

interface WsListener {
    fun onOpen(connection: WsConnection)
    fun onMessage(connection: WsConnection, text: String)
    fun onInboundBinary(connection: WsConnection) {}
    fun onClosed(connection: WsConnection, code: Int, reason: String)
    fun onFailure(connection: WsConnection, error: Throwable)
}

interface WsTransport {
    fun connect(request: WsRequest, listener: WsListener): WsConnection
}

class OkHttpWsTransport(
    private val client: OkHttpClient = defaultClient(),
) : WsTransport {

    override fun connect(request: WsRequest, listener: WsListener): WsConnection {
        val trimmedUrl = request.url.trim()
        // toHttpUrl() rejects ws/wss schemes outright; normalize to http/https before OkHttp URL parsing.
        val httpSchemeUrl = when {
            trimmedUrl.startsWith("wss://", ignoreCase = true) -> "https://" + trimmedUrl.substring(6)
            trimmedUrl.startsWith("ws://", ignoreCase = true) -> "http://" + trimmedUrl.substring(5)
            else -> trimmedUrl
        }
        val httpUrl = httpSchemeUrl.toHttpUrl().newBuilder()
            .addQueryParameter("token", request.token)
            .build()
        val okRequest = Request.Builder()
            .url(httpUrl)
            .header("Authorization", "Bearer ${request.token}")
            .build()

        val connection = OkHttpConnection()
        val wsListener = object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                connection.delegate = webSocket
                listener.onOpen(connection)
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                listener.onMessage(connection, text)
            }

            override fun onMessage(webSocket: WebSocket, bytes: okio.ByteString) {
                listener.onInboundBinary(connection)
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(code, reason)
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                listener.onClosed(connection, code, reason)
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                listener.onFailure(connection, t)
            }
        }
        val ws = client.newWebSocket(okRequest, wsListener)
        connection.delegate = ws
        return connection
    }

    private class OkHttpConnection : WsConnection {
        @Volatile var delegate: WebSocket? = null

        override fun send(text: String): Boolean = delegate?.send(text) ?: false

        override fun close(code: Int, reason: String): Boolean =
            delegate?.close(code, reason) ?: false

        override fun cancel() {
            delegate?.cancel()
        }

        override fun queueSize(): Long = delegate?.queueSize() ?: Long.MAX_VALUE
    }

    companion object {
        fun defaultClient(): OkHttpClient =
            OkHttpClient.Builder()
                .pingInterval(20, TimeUnit.SECONDS)
                .connectTimeout(10, TimeUnit.SECONDS)
                .readTimeout(0, TimeUnit.MILLISECONDS)
                .writeTimeout(15, TimeUnit.SECONDS)
                .retryOnConnectionFailure(false)
                .build()
    }
}
