package app.commcare.nova.androidpreview;

import android.Manifest;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.provider.MediaStore;
import android.webkit.GeolocationPermissions;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebView;

import java.io.File;
import java.io.IOException;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;

/** Connects the signed Preview page's media and location controls to Android. */
final class PreviewHostChrome extends WebChromeClient {
    private static final int CHOOSE_FILE = 20;
    private static final int REQUEST_PERMISSION = 21;
    private static final int CAMERA_FILE = 22;
    private static final int CAPTURE_PERMISSION = 23;
    private static final int CAPTURE_ACCESS =
            Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION;
    interface OriginCheck {
        boolean allows(Uri uri);
    }

    private final Activity host;
    private final OriginCheck trustedOrigin;
    private ValueCallback<Uri[]> files;
    private final List<File> captureFiles = new ArrayList<>();
    private File pendingCapture;
    private Uri captureUri;
    private Boolean pendingVideo;
    private PermissionRequest media;
    private String locationOrigin;
    private GeolocationPermissions.Callback location;
    private boolean askingPermission;

    PreviewHostChrome(Activity host, OriginCheck trustedOrigin) {
        this.host = host;
        this.trustedOrigin = trustedOrigin;
    }

    @Override
    public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
        if (!trustedOrigin.allows(Uri.parse(view.getUrl() == null ? "" : view.getUrl()))) return false;
        if (files != null) {
            callback.onReceiveValue(null);
            return true;
        }
        files = callback;
        if (params.isCaptureEnabled()) {
            for (String mediaType : params.getAcceptTypes()) {
                if (mediaType.startsWith("image/") || mediaType.startsWith("video/")) {
                    pendingVideo = mediaType.startsWith("video/");
                    if (granted(Manifest.permission.CAMERA)) openCamera();
                    else if (askingPermission) {
                        pendingVideo = null;
                        completeFiles(null);
                    }
                    else host.requestPermissions(new String[] { Manifest.permission.CAMERA }, CAPTURE_PERMISSION);
                    return true;
                }
            }
        }
        Intent picker = params.createIntent();
        try {
            host.startActivityForResult(picker, CHOOSE_FILE);
        } catch (ActivityNotFoundException unavailable) {
            completeFiles(null);
        }
        return true;
    }

    private void openCamera() {
        if (pendingVideo == null || files == null) return;
        boolean video = pendingVideo;
        pendingVideo = null;
        File directory = new File(host.getCacheDir(), "preview-captures");
        try {
            if (!directory.isDirectory() && !directory.mkdirs()) throw new IOException();
            pendingCapture = File.createTempFile("capture-", video ? ".mp4" : ".jpg", directory);
            captureFiles.add(pendingCapture);
            captureUri = PreviewCaptureFiles.getUriForFile(host, host.getPackageName() + ".previewcapture", pendingCapture);
            Intent capture = new Intent(video ? MediaStore.ACTION_VIDEO_CAPTURE : MediaStore.ACTION_IMAGE_CAPTURE);
            capture.putExtra(MediaStore.EXTRA_OUTPUT, captureUri);
            capture.setClipData(ClipData.newRawUri("Preview capture", captureUri));
            capture.addFlags(CAPTURE_ACCESS);
            host.startActivityForResult(capture, CAMERA_FILE);
        } catch (ActivityNotFoundException | SecurityException | IOException unavailable) {
            finishCapture(Activity.RESULT_CANCELED, null);
        }
    }

    private void finishCapture(int resultCode, Intent data) {
        Uri provided = captureUri;
        File file = pendingCapture;
        captureUri = null;
        pendingCapture = null;
        if (provided != null) host.revokeUriPermission(provided, CAPTURE_ACCESS);
        Uri returned = data == null ? null : data.getData();
        Uri ready = file != null && file.length() > 0 ? provided : returned;
        if (resultCode != Activity.RESULT_OK || ready == null || !"content".equals(ready.getScheme()))
            completeFiles(null);
        else completeFiles(new Uri[] { ready });
    }

    @Override
    public void onPermissionRequest(PermissionRequest request) {
        if (permissionPending() || !trustedOrigin.allows(request.getOrigin())) {
            request.deny();
            return;
        }
        Set<String> missing = new LinkedHashSet<>();
        for (String capability : request.getResources()) {
            String permission = switch (capability) {
                case PermissionRequest.RESOURCE_VIDEO_CAPTURE -> Manifest.permission.CAMERA;
                case PermissionRequest.RESOURCE_AUDIO_CAPTURE -> Manifest.permission.RECORD_AUDIO;
                default -> null;
            };
            if (permission == null) {
                request.deny();
                return;
            }
            if (!granted(permission)) missing.add(permission);
        }
        if (missing.isEmpty()) {
            request.grant(request.getResources());
            return;
        }
        media = request;
        askingPermission = true;
        host.requestPermissions(missing.toArray(new String[0]), REQUEST_PERMISSION);
    }

    @Override
    public void onPermissionRequestCanceled(PermissionRequest request) {
        if (media == request) media = null;
    }

    @Override
    public void onGeolocationPermissionsShowPrompt(String origin, GeolocationPermissions.Callback callback) {
        if (permissionPending() || !trustedOrigin.allows(Uri.parse(origin))) {
            callback.invoke(origin, false, false);
            return;
        }
        if (locationAvailable()) {
            callback.invoke(origin, true, false);
            return;
        }
        locationOrigin = origin;
        location = callback;
        askingPermission = true;
        host.requestPermissions(new String[] {
                Manifest.permission.ACCESS_COARSE_LOCATION, Manifest.permission.ACCESS_FINE_LOCATION
        }, REQUEST_PERMISSION);
    }

    @Override
    public void onGeolocationPermissionsHidePrompt() {
        location = null;
        locationOrigin = null;
    }

    void receivePermissionResult(int requestCode) {
        if (requestCode == CAPTURE_PERMISSION) {
            if (granted(Manifest.permission.CAMERA)) openCamera();
            else {
                pendingVideo = null;
                completeFiles(null);
            }
            return;
        }
        if (requestCode != REQUEST_PERMISSION) return;
        askingPermission = false;
        if (media != null) {
            PermissionRequest request = media;
            media = null;
            List<String> allowed = new ArrayList<>();
            for (String capability : request.getResources()) {
                if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(capability) && granted(Manifest.permission.CAMERA)) {
                    allowed.add(capability);
                }
                if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(capability) && granted(Manifest.permission.RECORD_AUDIO)) {
                    allowed.add(capability);
                }
            }
            if (allowed.isEmpty()) request.deny();
            else request.grant(allowed.toArray(new String[0]));
        }
        if (location != null) {
            GeolocationPermissions.Callback callback = location;
            String origin = locationOrigin;
            onGeolocationPermissionsHidePrompt();
            callback.invoke(origin, locationAvailable(), false);
        }
    }

    void receiveFileResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == CAMERA_FILE && files != null) {
            finishCapture(resultCode, data);
        } else if (requestCode == CHOOSE_FILE && files != null) {
            Uri[] result = FileChooserParams.parseResult(resultCode, data);
            if (result != null) {
                for (Uri item : result) {
                    if (!"content".equals(item.getScheme())) {
                        completeFiles(null);
                        return;
                    }
                }
            }
            completeFiles(result);
        }
    }

    void close() {
        pendingVideo = null;
        finishCapture(Activity.RESULT_CANCELED, null);
        for (File retained : captureFiles) retained.delete();
        captureFiles.clear();
        if (media != null) media.deny();
        media = null;
        if (location != null) location.invoke(locationOrigin, false, false);
        onGeolocationPermissionsHidePrompt();
    }

    private boolean permissionPending() {
        return askingPermission || (pendingVideo != null && !granted(Manifest.permission.CAMERA));
    }

    private boolean locationAvailable() {
        return granted(Manifest.permission.ACCESS_COARSE_LOCATION) || granted(Manifest.permission.ACCESS_FINE_LOCATION);
    }

    private boolean granted(String permission) {
        return host.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED;
    }

    private void completeFiles(Uri[] result) {
        ValueCallback<Uri[]> callback = files;
        files = null;
        if (callback != null) callback.onReceiveValue(result);
    }
}
