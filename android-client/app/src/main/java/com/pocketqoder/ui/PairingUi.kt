package com.pocketqoder.ui

import android.Manifest
import android.content.Context
import android.content.ContextWrapper
import android.content.pm.PackageManager
import android.view.Surface
import android.view.WindowManager
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.annotation.OptIn
import androidx.camera.core.CameraSelector
import androidx.camera.core.ExperimentalGetImage
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.LifecycleOwner
import com.google.mlkit.vision.barcode.BarcodeScanner
import com.google.mlkit.vision.barcode.BarcodeScannerOptions
import com.google.mlkit.vision.barcode.BarcodeScanning
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.common.InputImage
import com.pocketqoder.model.PairingConfig
import com.pocketqoder.model.PairingParser
import java.util.concurrent.Executor
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

private val ModalShape = RoundedCornerShape(3.dp)

@Composable
private fun darkFieldColors(accent: androidx.compose.ui.graphics.Color) = OutlinedTextFieldDefaults.colors(
    focusedTextColor = HudColors.TextPrimary,
    unfocusedTextColor = HudColors.TextPrimary,
    focusedBorderColor = accent,
    unfocusedBorderColor = HudColors.BorderDim,
    focusedLabelColor = accent,
    unfocusedLabelColor = HudColors.TextSecondary,
    cursorColor = accent,
    focusedContainerColor = HudColors.CodeBg,
    unfocusedContainerColor = HudColors.CodeBg
)

@Suppress("DEPRECATION")
@Composable
internal fun ManualPairingDialog(
    initialUrl: String,
    onDismiss: () -> Unit,
    onUseCamera: () -> Unit,
    onPair: (PairingConfig) -> Unit,
    onInteraction: () -> Unit
) {
    var url by remember { mutableStateOf(initialUrl) }
    var token by remember { mutableStateOf("") }
    var tokenVisible by remember { mutableStateOf(false) }
    var errorText by remember { mutableStateOf<String?>(null) }
    val latestInteraction by rememberUpdatedState(onInteraction)
    val view = LocalView.current

    LaunchedEffect(Unit) {
        (view.parent as? DialogWindowProvider)?.window?.let { window ->
            window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
        }
    }

    Dialog(
        onDismissRequest = {
            onInteraction()
            onDismiss()
        },
        properties = DialogProperties(
            usePlatformDefaultWidth = false,
            dismissOnBackPress = true,
            dismissOnClickOutside = true
        )
    ) {
        val latestClose by rememberUpdatedState(onDismiss)
        BoxWithConstraints(
            modifier = Modifier
                .fillMaxSize()
                .background(HudColors.OledBlack.copy(alpha = 0.88f))
                .windowInsetsPadding(WindowInsets.safeDrawing)
                .padding(8.dp),
            contentAlignment = Alignment.Center
        ) {
            val dialogHeight = minOf(maxHeight, 440.dp)
            val panelShape = rememberPixelNotchShape()
            val isCleartextWs = url.trim().startsWith("ws://", ignoreCase = true)

            Column(
                modifier = Modifier
                    .widthIn(max = 560.dp)
                    .fillMaxWidth()
                    .height(dialogHeight)
                    .clip(panelShape)
                    .background(HudColors.Panel)
                    .border(2.dp, HudColors.ToolExec, panelShape)
                    .padding(horizontal = 12.dp, vertical = 8.dp)
                    .wakeOnTouch(onInteraction),
                verticalArrangement = Arrangement.spacedBy(5.dp)
            ) {
                // Pinned title bar.
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    Text(
                        text = "Manual pairing",
                        color = HudColors.TextPrimary,
                        fontSize = 16.sp,
                        fontWeight = FontWeight.Bold,
                        modifier = Modifier.weight(1f)
                    )
                    Box(
                        modifier = Modifier
                            .background(HudColors.ToolExec.copy(alpha = 0.15f), ModalShape)
                            .border(1.dp, HudColors.ToolExec, ModalShape)
                            .padding(horizontal = 6.dp, vertical = 2.dp)
                    ) {
                        Text(
                            text = "WS / WSS",
                            color = HudColors.ToolExec,
                            fontSize = 10.sp,
                            fontFamily = FontFamily.Monospace,
                            fontWeight = FontWeight.Bold
                        )
                    }
                    Box(
                        modifier = Modifier
                            .size(48.dp)
                            .clip(ModalShape)
                            .clickable {
                                latestInteraction()
                                latestClose()
                            }
                            .semantics { contentDescription = "Close manual pairing" }
                            .testTag("manual-close-button"),
                        contentAlignment = Alignment.Center
                    ) {
                        Text("✕", color = HudColors.TextSecondary, fontSize = 18.sp, fontWeight = FontWeight.Bold)
                    }
                }

                // Scrollable fields (compact enough to fit side by side stack on landscape).
                Column(
                    modifier = Modifier
                        .weight(1f, fill = true)
                        .fillMaxWidth()
                        .verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(6.dp)
                ) {
                    OutlinedTextField(
                        value = url,
                        onValueChange = {
                            latestInteraction()
                            url = it
                            if (errorText != null) errorText = null
                        },
                        singleLine = true,
                        label = { Text("WebSocket URL", fontSize = 12.sp) },
                        placeholder = { Text("ws://192.168.1.50:8787", fontSize = 12.sp, color = HudColors.TextMuted) },
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, autoCorrectEnabled = false),
                        textStyle = TextStyle(fontSize = 14.sp, fontFamily = FontFamily.Monospace),
                        shape = ModalShape,
                        colors = darkFieldColors(HudColors.ToolExec),
                        modifier = Modifier
                            .fillMaxWidth()
                            .onFocusChanged { if (it.isFocused) latestInteraction() }
                            .testTag("manual-url-input")
                    )

                    OutlinedTextField(
                        value = token,
                        onValueChange = {
                            latestInteraction()
                            token = it
                            if (errorText != null) errorText = null
                        },
                        singleLine = true,
                        label = { Text("Pairing token", fontSize = 12.sp) },
                        placeholder = { Text("Token from bridge QR", fontSize = 12.sp, color = HudColors.TextMuted) },
                        visualTransformation = if (tokenVisible) VisualTransformation.None else PasswordVisualTransformation(),
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, autoCorrectEnabled = false),
                        textStyle = TextStyle(fontSize = 14.sp, fontFamily = FontFamily.Monospace),
                        shape = ModalShape,
                        colors = darkFieldColors(HudColors.ToolExec),
                        trailingIcon = {
                            TextButton(
                                onClick = {
                                    latestInteraction()
                                    tokenVisible = !tokenVisible
                                },
                                contentPadding = PaddingValues(horizontal = 8.dp)
                            ) {
                                Text(
                                    text = if (tokenVisible) "Hide" else "Show",
                                    fontSize = 12.sp,
                                    color = HudColors.ToolExec
                                )
                            }
                        },
                        modifier = Modifier
                            .fillMaxWidth()
                            .onFocusChanged { if (it.isFocused) latestInteraction() }
                            .testTag("manual-token-input")
                    )
                }

                // Pinned warning, friendly error and action buttons.
                Text(
                    text = "Security: ws:// is unencrypted — send your token only on a trusted LAN. Prefer wss:// for encryption.",
                    color = if (isCleartextWs) HudColors.AmberTemp else HudColors.TextSecondary,
                    fontSize = 11.sp,
                    lineHeight = 14.sp,
                    softWrap = true,
                    modifier = Modifier
                        .fillMaxWidth()
                        .testTag("manual-ws-warning")
                )

                val shownError = errorText
                if (shownError != null) {
                    Text(
                        text = shownError,
                        color = HudColors.Error,
                        fontSize = 11.sp,
                        lineHeight = 14.sp,
                        softWrap = true,
                        modifier = Modifier
                            .fillMaxWidth()
                            .testTag("manual-error-text")
                    )
                }

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    OutlinedButton(
                        onClick = {
                            onInteraction()
                            onUseCamera()
                        },
                        shape = ModalShape,
                        border = androidx.compose.foundation.BorderStroke(1.dp, HudColors.ToolExec),
                        colors = ButtonDefaults.outlinedButtonColors(contentColor = HudColors.ToolExec),
                        contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp),
                        modifier = Modifier
                            .heightIn(min = 48.dp)
                            .testTag("manual-to-scanner-button")
                    ) {
                        Text("QR camera", fontSize = 13.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, softWrap = false)
                    }

                    Button(
                        onClick = {
                            onInteraction()
                            val result = runCatching {
                                PairingParser.validate(url = url.trim(), token = token.trim())
                            }
                            result.fold(
                                onSuccess = { config ->
                                    errorText = null
                                    onPair(config)
                                    onDismiss()
                                },
                                onFailure = { throwable ->
                                    val detail = throwable.message?.takeIf { it.isNotBlank() }
                                    errorText = detail?.let { "Invalid pairing: $it" }
                                        ?: "Enter a ws:// or wss:// URL with a host and a non-empty pairing token."
                                }
                            )
                        },
                        shape = ModalShape,
                        colors = ButtonDefaults.buttonColors(
                            containerColor = HudColors.ToolExec,
                            contentColor = HudColors.OledBlack
                        ),
                        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 6.dp),
                        modifier = Modifier
                            .weight(1f)
                            .heightIn(min = 48.dp)
                            .testTag("manual-connect-button")
                    ) {
                        Text("Connect", fontSize = 14.sp, fontWeight = FontWeight.Bold, maxLines = 1, softWrap = false)
                    }
                }
            }
        }
    }
}

private fun findLifecycleOwner(context: Context): LifecycleOwner? {
    var current: Context? = context
    while (current != null) {
        if (current is LifecycleOwner) return current
        current = if (current is ContextWrapper) current.baseContext else null
    }
    return null
}

private class ScannerSessionHolder {
    @Volatile
    var disposed: Boolean = false
    var cameraProvider: ProcessCameraProvider? = null
    var imageAnalysis: ImageAnalysis? = null
}

private class QrCodeAnalyzer(
    private val scanner: BarcodeScanner,
    private val latched: AtomicBoolean,
    private val holder: ScannerSessionHolder,
    private val mainExecutor: Executor,
    private val onValidated: (PairingConfig) -> Unit
) : ImageAnalysis.Analyzer {
    private val busy = AtomicBoolean(false)

    @OptIn(markerClass = [ExperimentalGetImage::class])
    override fun analyze(imageProxy: ImageProxy) {
        if (holder.disposed || latched.get()) {
            imageProxy.close()
            return
        }
        if (!busy.compareAndSet(false, true)) {
            imageProxy.close()
            return
        }
        val mediaImage = imageProxy.image
        if (mediaImage == null) {
            busy.set(false)
            imageProxy.close()
            return
        }
        try {
            val rotationDegrees = imageProxy.imageInfo.rotationDegrees
            val inputImage = InputImage.fromMediaImage(mediaImage, rotationDegrees)
            scanner.process(inputImage)
                .addOnSuccessListener(mainExecutor) { barcodes ->
                    if (holder.disposed || latched.get()) return@addOnSuccessListener
                    for (barcode in barcodes) {
                        val raw = barcode.rawValue ?: continue
                        val parsed = runCatching { PairingParser.parse(raw) }.getOrNull()
                        if (parsed != null) {
                            if (latched.compareAndSet(false, true)) {
                                onValidated(parsed)
                            }
                            break
                        }
                    }
                }
                .addOnCompleteListener(mainExecutor) {
                    busy.set(false)
                    imageProxy.close()
                }
        } catch (_: Throwable) {
            busy.set(false)
            imageProxy.close()
        }
    }
}

@Suppress("DEPRECATION")
@Composable
internal fun QrScannerModal(
    onDismiss: () -> Unit,
    onManualEntry: () -> Unit,
    onPair: (PairingConfig) -> Unit,
    onInteraction: () -> Unit
) {
    val context = LocalContext.current
    val appContext = context.applicationContext
    val hasCameraHardware = remember {
        context.packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)
    }
    val lifecycleOwner = remember(context) { findLifecycleOwner(context) }

    val latestInteraction by rememberUpdatedState(onInteraction)
    val latestDismiss by rememberUpdatedState(onDismiss)
    val latestManual by rememberUpdatedState(onManualEntry)
    val latestPair by rememberUpdatedState(onPair)

    val view = LocalView.current
    LaunchedEffect(Unit) {
        (view.parent as? DialogWindowProvider)?.window?.let { window ->
            window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
        }
    }

    Dialog(
        onDismissRequest = {
            onInteraction()
            onDismiss()
        },
        properties = DialogProperties(
            usePlatformDefaultWidth = false,
            decorFitsSystemWindows = false,
            dismissOnBackPress = true,
            dismissOnClickOutside = false
        )
    ) {
        Box(modifier = Modifier.fillMaxSize().background(HudColors.OledBlack)) {
            var permissionGranted by remember {
                mutableStateOf(
                    ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) ==
                        PackageManager.PERMISSION_GRANTED
                )
            }
            var permissionDeniedOnce by rememberSaveable { mutableStateOf(false) }
            var scannedConfig by remember { mutableStateOf<PairingConfig?>(null) }
            var cameraError by remember { mutableStateOf<String?>(null) }
            var cameraStarting by remember { mutableStateOf(true) }
            var cameraBindTick by remember { mutableIntStateOf(0) }

            val holder = remember { ScannerSessionHolder() }
            val latched = remember { AtomicBoolean(false) }
            val mainExecutor = remember { ContextCompat.getMainExecutor(context) }
            val analysisExecutor = remember { Executors.newSingleThreadExecutor() }
            val barcodeScanner = remember {
                BarcodeScanning.getClient(
                    BarcodeScannerOptions.Builder()
                        .setBarcodeFormats(Barcode.FORMAT_QR_CODE)
                        .build()
                )
            }
            val cameraProviderFuture = remember {
                ProcessCameraProvider.getInstance(appContext)
            }

            val previewView = remember {
                PreviewView(context).apply {
                    implementationMode = PreviewView.ImplementationMode.COMPATIBLE
                    scaleType = PreviewView.ScaleType.FILL_CENTER
                }
            }

            val attachAnalyzer = remember(holder, latched, barcodeScanner, analysisExecutor, mainExecutor) {
                { analysis: ImageAnalysis, onFound: (PairingConfig) -> Unit ->
                    analysis.clearAnalyzer()
                    analysis.setAnalyzer(
                        analysisExecutor,
                        QrCodeAnalyzer(
                            scanner = barcodeScanner,
                            latched = latched,
                            holder = holder,
                            mainExecutor = mainExecutor,
                            onValidated = onFound
                        )
                    )
                }
            }

            val currentScannedSetter by rememberUpdatedState<(PairingConfig?) -> Unit> { scannedConfig = it }

            val permissionLauncher = rememberLauncherForActivityResult(
                contract = ActivityResultContracts.RequestPermission()
            ) { granted ->
                permissionGranted = granted
                if (!granted) permissionDeniedOnce = true
                latestInteraction()
            }

            // Permission prompt is launched only by explicit user button taps, never automatically on open.

            if (lifecycleOwner != null) {
                DisposableEffect(lifecycleOwner) {
                    val observer = LifecycleEventObserver { _, event ->
                        if (event == Lifecycle.Event.ON_RESUME) {
                            permissionGranted = ContextCompat.checkSelfPermission(
                                context,
                                Manifest.permission.CAMERA
                            ) == PackageManager.PERMISSION_GRANTED
                        }
                    }
                    lifecycleOwner.lifecycle.addObserver(observer)
                    onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
                }
            }

            // Async CameraX binding — never blocks the main thread on future.get().
            LaunchedEffect(permissionGranted, hasCameraHardware, lifecycleOwner, cameraBindTick) {
                val owner = lifecycleOwner
                if (!permissionGranted || !hasCameraHardware || owner == null) return@LaunchedEffect
                cameraStarting = true
                cameraError = null

                cameraProviderFuture.addListener({
                    if (holder.disposed) return@addListener
                    val provider = runCatching { cameraProviderFuture.get() }.getOrElse { error ->
                        cameraStarting = false
                        cameraError = "Camera service unavailable (${error.message ?: "init failed"}). Pair manually instead."
                        return@addListener
                    }
                    holder.cameraProvider = provider
                    runCatching {
                        provider.unbindAll()
                        val backAvailable = runCatching {
                            provider.hasCamera(CameraSelector.DEFAULT_BACK_CAMERA)
                        }.getOrDefault(false)
                        val frontAvailable = runCatching {
                            provider.hasCamera(CameraSelector.DEFAULT_FRONT_CAMERA)
                        }.getOrDefault(false)
                        val selector = when {
                            backAvailable -> CameraSelector.DEFAULT_BACK_CAMERA
                            frontAvailable -> CameraSelector.DEFAULT_FRONT_CAMERA
                            else -> null
                        }
                        if (selector == null) {
                            cameraStarting = false
                            cameraError = "No camera hardware is available. Use manual pairing below."
                        } else {
                            val rotation = previewView.display?.rotation ?: Surface.ROTATION_0
                            val previewUseCase = Preview.Builder()
                                .setTargetRotation(rotation)
                                .build()
                                .also { it.setSurfaceProvider(previewView.surfaceProvider) }
                            val analysisUseCase = ImageAnalysis.Builder()
                                .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                                .setTargetRotation(rotation)
                                .build()
                            holder.imageAnalysis = analysisUseCase
                            attachAnalyzer(analysisUseCase) { config ->
                                if (!holder.disposed) {
                                    analysisUseCase.clearAnalyzer()
                                    currentScannedSetter(config)
                                }
                            }
                            provider.bindToLifecycle(owner, selector, previewUseCase, analysisUseCase)
                            cameraStarting = false
                            cameraError = null
                        }
                    }.onFailure { error ->
                        cameraStarting = false
                        cameraError = "Could not start camera (${error.message ?: "bind failed"}). Use manual pairing below."
                    }
                }, mainExecutor)
            }

            // Keep target rotation aligned with display rotation changes (sensor landscape flips).
            DisposableEffect(previewView) {
                val listener = android.view.View.OnLayoutChangeListener { _, _, _, _, _, _, _, _, _ ->
                    val rotation = previewView.display?.rotation ?: Surface.ROTATION_0
                    runCatching { holder.imageAnalysis?.targetRotation = rotation }
                }
                previewView.addOnLayoutChangeListener(listener)
                onDispose { previewView.removeOnLayoutChangeListener(listener) }
            }

            DisposableEffect(Unit) {
                onDispose {
                    holder.disposed = true
                    runCatching { holder.imageAnalysis?.clearAnalyzer() }
                    runCatching { holder.cameraProvider?.unbindAll() }
                    holder.imageAnalysis = null
                    runCatching { barcodeScanner.close() }
                    analysisExecutor.shutdownNow()
                }
            }

            if (permissionGranted && hasCameraHardware) {
                AndroidView(
                    factory = { previewView },
                    modifier = Modifier.fillMaxSize()
                )
                ScannerReticle(modifier = Modifier.align(Alignment.Center))
            }

            // Top cutout-safe bar.
            Row(
                modifier = Modifier
                    .align(Alignment.TopCenter)
                    .fillMaxWidth()
                    .windowInsetsPadding(WindowInsets.safeDrawing)
                    .padding(horizontal = 10.dp, vertical = 6.dp)
                    .wakeOnTouch(onInteraction),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                Box(
                    modifier = Modifier
                        .background(HudColors.OledBlack.copy(alpha = 0.85f), ModalShape)
                        .border(1.dp, HudColors.ToolExec, ModalShape)
                        .padding(horizontal = 10.dp, vertical = 6.dp)
                ) {
                    Text(
                        text = "Scan pairing QR",
                        color = HudColors.ToolExec,
                        fontSize = 14.sp,
                        fontWeight = FontWeight.Bold
                    )
                }
                Spacer(modifier = Modifier.weight(1f))
                Box(
                    modifier = Modifier
                        .size(48.dp)
                        .background(HudColors.OledBlack.copy(alpha = 0.85f), ModalShape)
                        .border(1.dp, HudColors.BorderDim, ModalShape)
                        .clip(ModalShape)
                        .clickable {
                            latestInteraction()
                            latestDismiss()
                        }
                        .semantics { contentDescription = "Close QR scanner" }
                        .testTag("scanner-close-button"),
                    contentAlignment = Alignment.Center
                ) {
                    Text("✕", color = HudColors.TextPrimary, fontSize = 18.sp, fontWeight = FontWeight.Bold)
                }
            }

            // Center status / fallback messaging (permission denial, no camera, bind errors).
            val statusMessage: String? = when {
                !hasCameraHardware -> "This device has no camera available. Pair with URL and token instead."
                !permissionGranted -> if (permissionDeniedOnce) {
                    "Camera permission was denied. Enable camera access to scan, or use manual pairing below."
                } else {
                    "Camera permission is needed to scan the QR code. Grant access or pair manually."
                }
                cameraError != null -> cameraError
                else -> null
            }

            if (statusMessage != null) {
                Column(
                    modifier = Modifier
                        .align(Alignment.Center)
                        .windowInsetsPadding(WindowInsets.safeDrawing)
                        .padding(horizontal = 16.dp)
                        .widthIn(max = 480.dp)
                        .background(HudColors.OledBlack.copy(alpha = 0.94f), ModalShape)
                        .border(2.dp, HudColors.Approval, ModalShape)
                        .padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                    horizontalAlignment = Alignment.CenterHorizontally
                ) {
                    Text(
                        text = statusMessage,
                        color = HudColors.TextPrimary,
                        fontSize = 13.sp,
                        lineHeight = 18.sp
                    )
                    if (hasCameraHardware && !permissionGranted) {
                        Button(
                            onClick = {
                                latestInteraction()
                                permissionLauncher.launch(Manifest.permission.CAMERA)
                            },
                            shape = ModalShape,
                            colors = ButtonDefaults.buttonColors(
                                containerColor = HudColors.ToolExec,
                                contentColor = HudColors.OledBlack
                            ),
                            modifier = Modifier
                                .heightIn(min = 48.dp)
                                .testTag("grant-camera-button")
                        ) {
                            Text("Grant permission", fontWeight = FontWeight.Bold, fontSize = 13.sp)
                        }
                    }
                }
            } else if (scannedConfig == null) {
                Box(
                    modifier = Modifier
                        .align(Alignment.BottomCenter)
                        .padding(bottom = 68.dp)
                        .background(HudColors.OledBlack.copy(alpha = 0.82f), ModalShape)
                        .padding(horizontal = 12.dp, vertical = 6.dp)
                ) {
                    Text(
                        text = if (cameraStarting) "Starting camera…" else "Align the bridge pairing QR inside the frame",
                        color = HudColors.TextSecondary,
                        fontSize = 12.sp
                    )
                }
            }

            // Latched QR confirmation card — onPair only fires on explicit confirmation.
            val pendingScan = scannedConfig
            if (pendingScan != null) {
                Column(
                    modifier = Modifier
                        .align(Alignment.Center)
                        .windowInsetsPadding(WindowInsets.safeDrawing)
                        .padding(horizontal = 12.dp, vertical = 48.dp)
                        .widthIn(max = 540.dp)
                        .background(HudColors.Panel, ModalShape)
                        .border(2.dp, HudColors.Success, ModalShape)
                        .padding(12.dp)
                        .wakeOnTouch(onInteraction),
                    verticalArrangement = Arrangement.spacedBy(6.dp)
                ) {
                    Text(
                        text = "QR code verified — pair with this bridge?",
                        color = HudColors.Success,
                        fontSize = 14.sp,
                        fontWeight = FontWeight.Bold
                    )
                    SelectionContainer {
                        Text(
                            text = pendingScan.url,
                            color = HudColors.TextPrimary,
                            fontSize = 13.sp,
                            fontFamily = FontFamily.Monospace,
                            softWrap = true,
                            modifier = Modifier.testTag("scanned-url-text")
                        )
                    }
                    Text(
                        text = "Token: ${maskToken(pendingScan.token)}",
                        color = HudColors.TextSecondary,
                        fontSize = 12.sp,
                        fontFamily = FontFamily.Monospace
                    )
                    if (pendingScan.url.startsWith("ws://", ignoreCase = true)) {
                        Text(
                            text = "ws:// is unencrypted — connect only on a trusted LAN.",
                            color = HudColors.AmberTemp,
                            fontSize = 11.sp
                        )
                    }
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        OutlinedButton(
                            onClick = {
                                latestInteraction()
                                currentScannedSetter(null)
                                latched.set(false)
                                val analysis = holder.imageAnalysis
                                if (analysis != null) {
                                    attachAnalyzer(analysis) { config ->
                                        if (!holder.disposed) {
                                            analysis.clearAnalyzer()
                                            currentScannedSetter(config)
                                        }
                                    }
                                } else {
                                    cameraBindTick += 1
                                }
                            },
                            shape = ModalShape,
                            border = androidx.compose.foundation.BorderStroke(1.dp, HudColors.TextSecondary),
                            colors = ButtonDefaults.outlinedButtonColors(contentColor = HudColors.TextPrimary),
                            modifier = Modifier
                                .heightIn(min = 48.dp)
                                .testTag("rescan-button")
                        ) {
                            Text("Rescan", fontWeight = FontWeight.SemiBold, fontSize = 13.sp)
                        }
                        Button(
                            onClick = {
                                latestInteraction()
                                val config = pendingScan
                                holder.imageAnalysis?.clearAnalyzer()
                                latestPair(config)
                                latestDismiss()
                            },
                            shape = ModalShape,
                            colors = ButtonDefaults.buttonColors(
                                containerColor = HudColors.Success,
                                contentColor = HudColors.OledBlack
                            ),
                            modifier = Modifier
                                .weight(1f)
                                .heightIn(min = 48.dp)
                                .testTag("confirm-pair-button")
                        ) {
                            Text("Confirm pairing", fontWeight = FontWeight.Bold, fontSize = 14.sp)
                        }
                    }
                }
            }

            // Pinned bottom manual fallback bar — always present in every scanner state.
            Row(
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .fillMaxWidth()
                    .windowInsetsPadding(WindowInsets.safeDrawing)
                    .padding(horizontal = 10.dp, vertical = 6.dp)
                    .background(HudColors.OledBlack.copy(alpha = 0.86f), ModalShape),
                horizontalArrangement = Arrangement.Center,
                verticalAlignment = Alignment.CenterVertically
            ) {
                OutlinedButton(
                    onClick = {
                        latestInteraction()
                        latestManual()
                    },
                    shape = ModalShape,
                    border = androidx.compose.foundation.BorderStroke(1.dp, HudColors.ToolExec),
                    colors = ButtonDefaults.outlinedButtonColors(contentColor = HudColors.ToolExec),
                    modifier = Modifier
                        .heightIn(min = 48.dp)
                        .widthIn(min = 150.dp)
                        .testTag("scanner-manual-button")
                ) {
                    Text("Manual entry", fontWeight = FontWeight.Bold, fontSize = 13.sp)
                }
            }
        }
    }
}

@Composable
private fun ScannerReticle(modifier: Modifier = Modifier) {
    Canvas(
        modifier = modifier
            .size(width = 220.dp, height = 140.dp)
    ) {
        val stroke = 10f
        val arm = size.width * 0.18f
        val armV = size.height * 0.22f
        val color = HudColors.ToolExec
        // Top-left
        drawRect(color, Offset(0f, 0f), Size(arm, stroke))
        drawRect(color, Offset(0f, 0f), Size(stroke, armV))
        // Top-right
        drawRect(color, Offset(size.width - arm, 0f), Size(arm, stroke))
        drawRect(color, Offset(size.width - stroke, 0f), Size(stroke, armV))
        // Bottom-left
        drawRect(color, Offset(0f, size.height - stroke), Size(arm, stroke))
        drawRect(color, Offset(0f, size.height - armV), Size(stroke, armV))
        // Bottom-right
        drawRect(color, Offset(size.width - arm, size.height - stroke), Size(arm, stroke))
        drawRect(color, Offset(size.width - stroke, size.height - armV), Size(stroke, armV))
    }
}

private fun maskToken(token: String): String {
    val trimmed = token.trim()
    if (trimmed.isEmpty()) return "(empty)"
    return if (trimmed.length <= 4) "••••" else "••••" + trimmed.takeLast(4)
}
