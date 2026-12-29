package com.pocketqoder.pairing

import androidx.annotation.OptIn
import androidx.camera.core.ExperimentalGetImage
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import com.google.mlkit.vision.barcode.BarcodeScanner
import com.google.mlkit.vision.barcode.BarcodeScannerOptions
import com.google.mlkit.vision.barcode.BarcodeScanning
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.common.InputImage
import com.pocketqoder.model.PairingConfig
import com.pocketqoder.model.PairingParser
import java.util.concurrent.Executor
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

class QrCodeAnalyzer(
    private val onPairingFound: (PairingConfig) -> Unit,
    private val onInvalidQr: (() -> Unit)? = null,
    private val scanner: BarcodeScanner = createDefaultScanner(),
    val executor: ExecutorService = Executors.newSingleThreadExecutor { r ->
        Thread(r, "pq-qr-analyzer").apply { isDaemon = true }
    },
) : ImageAnalysis.Analyzer {

    private val latched = AtomicBoolean(false)
    private val directExecutor = Executor { it.run() }
    @Volatile private var closed = false

    val isLatched: Boolean get() = latched.get()

    fun resetLatch() {
        latched.set(false)
    }

    fun handleRawPayloads(rawValues: List<String>): Boolean {
        if (closed || latched.get()) return false
        for (raw in rawValues) {
            val parsed = try {
                PairingParser.parse(raw)
            } catch (_: IllegalArgumentException) {
                null
            }
            if (parsed != null && latched.compareAndSet(false, true)) {
                onPairingFound(parsed)
                return true
            }
        }
        if (rawValues.isNotEmpty() && !closed) {
            onInvalidQr?.invoke()
        }
        return false
    }

    @OptIn(markerClass = [ExperimentalGetImage::class])
    override fun analyze(imageProxy: ImageProxy) {
        val closedOnce = AtomicBoolean(false)
        val closeFrame = {
            if (closedOnce.compareAndSet(false, true)) {
                runCatching { imageProxy.close() }
            }
        }

        if (closed || latched.get()) {
            closeFrame()
            return
        }
        val mediaImage = imageProxy.image
        if (mediaImage == null) {
            closeFrame()
            return
        }

        val inputImage = try {
            InputImage.fromMediaImage(mediaImage, imageProxy.imageInfo.rotationDegrees)
        } catch (_: Exception) {
            closeFrame()
            return
        }

        try {
            scanner.process(inputImage)
                .addOnSuccessListener(directExecutor) { barcodes ->
                    if (!closed) {
                        handleRawPayloads(barcodes.mapNotNull { it.rawValue })
                    }
                }
                .addOnFailureListener(directExecutor) {
                    // Malformed frame or closed detector; keep scanning subsequent frames.
                }
                .addOnCompleteListener(directExecutor) {
                    closeFrame()
                }
        } catch (_: Exception) {
            closeFrame()
        }
    }

    @Synchronized
    fun close() {
        if (closed) return
        closed = true
        latched.set(true)
        try {
            scanner.close()
        } finally {
            executor.shutdown()
        }
    }

    companion object {
        fun createDefaultScanner(): BarcodeScanner =
            BarcodeScanning.getClient(
                BarcodeScannerOptions.Builder()
                    .setBarcodeFormats(Barcode.FORMAT_QR_CODE)
                    .build(),
            )

        const val BACKPRESSURE_STRATEGY: Int = ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST
    }
}
