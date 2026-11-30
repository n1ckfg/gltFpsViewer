import * as THREE from 'three';
import { PointerLockControls } from 'three/addons/controls/PointerLockControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { TransformControls } from 'three/addons/controls/TransformControls.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { Recorder } from './recorder.js';
import { Palette } from './palette.js';
import { LevelsShader } from './levels.js';

let camera, scene, renderer, controls, gridHelper, transformControl;
let viewerLights = []; // The viewer's own lights, as opposed to any in a loaded model
let composer, levelsPass;
// The post chain is only worth its cost when the levels actually change something
let useComposer = false;

let moveForward = false;
let moveBackward = false;
let moveLeft = false;
let moveRight = false;
let moveUp = false;
let moveDown = false;
let isRunning = false;

let prevTime = performance.now();
const velocity = new THREE.Vector3();
const direction = new THREE.Vector3();

let recorder, countdownEl, recIndicatorEl, recTimeEl;
let recTimeLabel = '';
let flashEl;
let photoRequested = false;
let palette;

// Key under which viewer state is stored in the exported scene's extras
const VIEWER_STATE_KEY = 'gltFpsViewer';

// Decodes KHR_draco_mesh_compression. Shared by every load so that the decoder
// and its workers are only set up once, and not until a Draco file turns up.
// The path goes through the import map, so the decoder always matches the
// version of three.js in use.
const dracoLoader = new DRACOLoader();
dracoLoader.setDecoderPath( import.meta.resolve( 'three/addons/libs/draco/gltf/' ) );

// While a take is armed or running, render at the resolution the video is
// actually encoded at instead of the display's full device pixel ratio. The
// output resolution is unchanged — the frames were being scaled down to it
// anyway — but far fewer pixels are drawn, and the capture can then read the
// WebGL canvas directly instead of copying it. Set to false to always render at
// full device resolution, at the cost of a lower captured frame rate.
const MATCH_RENDER_SCALE_TO_CAPTURE = true;
let currentPixelRatio = window.devicePixelRatio;

let loadedModels = [];
let selectedNode = null; // Currently selected node for scene graph navigation
let selectionHelper = null; // BoxHelper for visual highlight

init();
animate();

function init() {
    scene = new THREE.Scene();
    //scene.background = new THREE.Color( 0x000000 );
    //scene.fog = new THREE.Fog( 0x000000, 0, 750 );
    scene.background = new THREE.Color( 0x87ceeb );
    scene.fog = new THREE.Fog( 0x87ceeb, 0, 750 );

    const light = new THREE.HemisphereLight( 0xeeeeff, 0x777788, 2.5 );
    light.position.set( 0.5, 1, 0.75 );
    scene.add( light );

    const dirLight = new THREE.DirectionalLight( 0xffffff, 3 );
    dirLight.position.set( 1, 1, 1 );
    scene.add( dirLight );

    viewerLights = [ light, dirLight ];

    camera = new THREE.PerspectiveCamera( 75, window.innerWidth / window.innerHeight, 0.1, 1000 );
    camera.position.y = 2;
    camera.position.z = 5;

    renderer = new THREE.WebGLRenderer( { antialias: true } );
    renderer.setPixelRatio( window.devicePixelRatio );
    renderer.setSize( window.innerWidth, window.innerHeight );
    document.body.appendChild( renderer.domElement );

    // Post-processing: the levels pass runs last, after OutputPass has encoded
    // the frame to sRGB, so it adjusts display values rather than linear ones.
    composer = new EffectComposer( renderer );
    // EffectComposer's default targets have no MSAA, which would drop the
    // renderer's antialiasing whenever the post chain is in use. Set before the
    // targets are first allocated so the samples take effect.
    composer.renderTarget1.samples = 4;
    composer.renderTarget2.samples = 4;
    composer.setPixelRatio( window.devicePixelRatio );
    composer.setSize( window.innerWidth, window.innerHeight );
    composer.addPass( new RenderPass( scene, camera ) );
    composer.addPass( new OutputPass() );
    levelsPass = new ShaderPass( LevelsShader );
    composer.addPass( levelsPass );

    palette = new Palette( {
        onBackgroundChange: setBackgroundColor,
        onLevelsChange: setLevels
    } );

    controls = new PointerLockControls( camera, document.body );

    countdownEl = document.getElementById( 'countdown' );
    recIndicatorEl = document.getElementById( 'rec-indicator' );
    recTimeEl = document.getElementById( 'rec-time' );
    flashEl = document.getElementById( 'flash' );

    recorder = new Recorder( renderer.domElement, {
        onStateChange: onRecorderStateChange
    } );
    updateRecorderHud( recorder.state );

    const instructions = document.getElementById( 'instructions' );

    transformControl = new TransformControls(camera, renderer.domElement);
    transformControl.addEventListener('dragging-changed', function (event) {
        // Prevent pointer lock while dragging transform controls
    });
    scene.add(transformControl);

    const raycaster = new THREE.Raycaster();
    const mouse = new THREE.Vector2();

    document.addEventListener('pointerdown', (event) => {
        if (palette.contains(event.target)) return;
        if (controls.isLocked) return;

        if (transformControl.dragging || transformControl.axis !== null) {
            return;
        }

        mouse.x = (event.clientX / window.innerWidth) * 2 - 1;
        mouse.y = -(event.clientY / window.innerHeight) * 2 - 1; // wait, +1 for ThreeJS standard

        // Let's fix Y coordinate mapping correctly
        mouse.y = -(event.clientY / window.innerHeight) * 2 + 1;

        raycaster.setFromCamera(mouse, camera);

        const intersects = raycaster.intersectObjects(loadedModels, true);

        if (intersects.length > 0) {
            let object = intersects[0].object;
            // Select the exact node hit for scene graph navigation
            selectNode(object);
            // But attach transform controls to the top-level loaded model
            let modelRoot = object;
            while (modelRoot.parent && !loadedModels.includes(modelRoot)) {
                modelRoot = modelRoot.parent;
            }
            if (loadedModels.includes(modelRoot)) {
                transformControl.attach(modelRoot);
                return;
            }
        }
        
        // If clicking empty space, detach transform control and lock pointer
        selectNode(null);
        transformControl.detach();
        controls.lock();
    });

    controls.addEventListener( 'lock', function () {
        instructions.style.display = 'none';
        palette.close();
        // PointerLockControls dispatches this event *before* it assigns
        // isLocked, so the new state has to be passed in explicitly.
        updateWidgetVisibility( true );
    } );

    controls.addEventListener( 'unlock', function () {
        instructions.style.display = 'flex';
        updateWidgetVisibility( false );
    } );

    scene.add( controls.getObject() );

    const onKeyDown = function ( event ) {
        if ( event.code === 'Escape' && palette.isOpen ) {
            palette.close();
            return;
        }

        // TAB toggles menu mode: it dismisses the menu and returns to flight,
        // or pauses out of flight. Handled ahead of the panel guard below so it
        // works even while one of the panel's controls has focus.
        if ( event.code === 'Tab' ) {
            event.preventDefault(); // don't let the browser walk focus instead
            if ( controls.isLocked ) controls.unlock();
            else controls.lock();
            return;
        }

        // Let the panel's own controls handle their keys (arrows nudge sliders)
        if ( palette.contains( event.target ) && event.code !== 'KeyC' ) return;

        // R toggles recording in both flight and manipulation modes
        if ( event.code === 'KeyR' ) {
            if ( !event.repeat ) recorder.toggle();
            return;
        }

        // Space takes a photo in both modes. The canvas is only readable right
        // after a render, so the capture itself happens in animate().
        if ( event.code === 'Space' ) {
            event.preventDefault();
            if ( !event.repeat ) photoRequested = true;
            return;
        }

        // Arrow keys: scene graph navigation (only when pointer is unlocked)
        if ( !controls.isLocked ) {
            switch ( event.code ) {
                case 'ArrowUp':
                    navigateSceneGraph( 'parent' );
                    return;
                case 'ArrowDown':
                    navigateSceneGraph( 'child' );
                    return;
                case 'ArrowLeft':
                    navigateSceneGraph( 'prevSibling' );
                    return;
                case 'ArrowRight':
                    navigateSceneGraph( 'nextSibling' );
                    return;
                case 'Backspace':
                case 'Delete':
                    deleteSelectedNode();
                    return;
            }
        }

        switch ( event.code ) {
            case 'ArrowUp':
            case 'KeyW':
                moveForward = true;
                break;
            case 'ArrowLeft':
            case 'KeyA':
                moveLeft = true;
                break;
            case 'ArrowDown':
            case 'KeyS':
                moveBackward = true;
                break;
            case 'ArrowRight':
            case 'KeyD':
                moveRight = true;
                break;
            case 'KeyE':
                moveDown = true;
                break;
            case 'KeyQ':
                moveUp = true;
                break;
            case 'ShiftLeft':
            case 'ShiftRight':
                isRunning = true;
                break;
            case 'KeyO':
                exportScene();
                break;
            case 'KeyC':
                palette.toggle();
                // The panel needs the cursor back
                if ( palette.isOpen && controls.isLocked ) controls.unlock();
                break;
            case 'Digit1':
                if (transformControl) transformControl.setMode('translate');
                break;
            case 'Digit2':
                if (transformControl) transformControl.setMode('rotate');
                break;
            case 'Digit3':
                if (transformControl) transformControl.setMode('scale');
                break;
        }
    };

    const onKeyUp = function ( event ) {
        switch ( event.code ) {
            case 'ArrowUp':
            case 'KeyW':
                moveForward = false;
                break;
            case 'ArrowLeft':
            case 'KeyA':
                moveLeft = false;
                break;
            case 'ArrowDown':
            case 'KeyS':
                moveBackward = false;
                break;
            case 'ArrowRight':
            case 'KeyD':
                moveRight = false;
                break;
            case 'KeyE':
                moveDown = false;
                break;
            case 'KeyQ':
                moveUp = false;
                break;
            case 'ShiftLeft':
            case 'ShiftRight':
                isRunning = false;
                break;
        }
    };

    document.addEventListener( 'keydown', onKeyDown );
    document.addEventListener( 'keyup', onKeyUp );

    window.addEventListener( 'resize', onWindowResize );

    // Drag and Drop
    document.addEventListener('dragover', (e) => {
        e.preventDefault();
        e.stopPropagation();
    });

    document.addEventListener('drop', (e) => {
        e.preventDefault();
        e.stopPropagation();

        if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
            const files = Array.from(e.dataTransfer.files);
            const fileMap = new Map();
            let rootFile = null;

            files.forEach(file => {
                fileMap.set(file.name, file);
                if (file.name.match(/\.(gltf|glb)$/i)) {
                    rootFile = file;
                }
            });

            if (!rootFile) {
                alert('No .gltf or .glb file found in the dropped files.');
                return;
            }

            const manager = new THREE.LoadingManager();
            const objectURLs = [];

            manager.setURLModifier((url) => {
                try {
                    const parsedUrl = new URL(url, window.location.href);
                    const pathname = parsedUrl.pathname;
                    const filename = pathname.substring(pathname.lastIndexOf('/') + 1);
                    if (fileMap.has(filename)) {
                        const blobUrl = URL.createObjectURL(fileMap.get(filename));
                        objectURLs.push(blobUrl);
                        return blobUrl;
                    }
                } catch (e) {
                    const filename = url.substring(url.lastIndexOf('/') + 1);
                    if (fileMap.has(filename)) {
                        const blobUrl = URL.createObjectURL(fileMap.get(filename));
                        objectURLs.push(blobUrl);
                        return blobUrl;
                    }
                }
                return url;
            });

            const loader = new GLTFLoader(manager);
            loader.setDRACOLoader(dracoLoader);
            const rootUrl = URL.createObjectURL(rootFile);
            objectURLs.push(rootUrl);

            loader.load(rootUrl, (gltf) => {
                const isFirstModel = loadedModels.length === 0;

                if (isFirstModel) {
                    scene.add(gltf.scene);
                    loadedModels.push(gltf.scene);
                    updateWidgetVisibility();
                } else {
                    const newModel = gltf.scene;
                    const box = new THREE.Box3().setFromObject(newModel);
                    
                    const rayDir = new THREE.Vector3();
                    camera.getWorldDirection(rayDir);
                    
                    let t = 2.0;
                    const step = 0.5;
                    const maxT = 1000.0;
                    let placed = false;
                    
                    const existingBoxes = loadedModels.map(m => new THREE.Box3().setFromObject(m));
                    
                    while (t < maxT) {
                        const P = camera.position.clone().add(rayDir.clone().multiplyScalar(t));
                        const testBox = box.clone().translate(P);
                        
                        let intersects = false;
                        for (const eBox of existingBoxes) {
                            if (testBox.intersectsBox(eBox)) {
                                intersects = true;
                                break;
                            }
                        }
                        
                        if (!intersects) {
                            newModel.position.copy(P);
                            placed = true;
                            break;
                        }
                        
                        t += step;
                    }
                    
                    if (!placed) {
                        newModel.position.copy(camera.position.clone().add(rayDir.clone().multiplyScalar(5)));
                    }
                    
                    scene.add(newModel);
                    loadedModels.push(newModel);
                }
                console.log("Model loaded successfully");

                // A .glb saved by this viewer carries background/levels/pose in
                // its scene extras. Only honour it when opening into an empty
                // scene, so dropping a second model doesn't yank the view.
                const state = gltf.scene.userData ? gltf.scene.userData[ VIEWER_STATE_KEY ] : null;
                if ( state ) {
                    if ( isFirstModel ) applyViewerState( state );
                    else console.log( 'Ignoring viewer state in .glb (scene already has models)' );
                }

                objectURLs.forEach(url => URL.revokeObjectURL(url));
            }, undefined, (error) => {
                console.error(error);
                alert('Error loading model.');
                objectURLs.forEach(url => URL.revokeObjectURL(url));

                // DRACOLoader remembers a failed decoder download for good;
                // forget it, so the next Draco file can try again.
                if (dracoLoader.decoderPending) {
                    dracoLoader.decoderPending.catch(() => { dracoLoader.decoderPending = null; });
                }
            });
        }
    });

    // Add a simple ground
    const groundGeometry = new THREE.PlaneGeometry( 2000, 2000, 100, 100 );
    groundGeometry.rotateX( - Math.PI / 2 );
    
    // Grid Helper
    gridHelper = new THREE.GridHelper(200, 200);
    scene.add(gridHelper);
}

function onWindowResize() {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize( window.innerWidth, window.innerHeight );
    composer.setSize( window.innerWidth, window.innerHeight );
    applyCaptureRenderScale();
}

function animate() {
    requestAnimationFrame( animate );

    const time = performance.now();

    if ( controls.isLocked === true ) {
        const delta = ( time - prevTime ) / 1000;

        velocity.x -= velocity.x * 10.0 * delta;
        velocity.z -= velocity.z * 10.0 * delta;
        velocity.y -= velocity.y * 10.0 * delta;

        direction.z = Number( moveForward ) - Number( moveBackward );
        direction.x = Number( moveRight ) - Number( moveLeft );
        direction.y = Number( moveUp ) - Number( moveDown );
        direction.normalize(); // this ensures consistent movements in all directions

        const speed = isRunning ? 50.0 : 25.0; // Units per second

        if ( moveForward || moveBackward ) velocity.z -= direction.z * speed * delta;
        if ( moveLeft || moveRight ) velocity.x -= direction.x * speed * delta;
        if ( moveUp || moveDown ) velocity.y -= direction.y * speed * delta;

        controls.moveRight( - velocity.x * delta );
        controls.moveForward( - velocity.z * delta );
        controls.getObject().position.y += velocity.y * delta;
    }

    prevTime = time;

    // update() re-traverses the target's whole subtree, so skip it while the
    // helper is hidden (which is exactly when capture is running).
    if ( selectionHelper && selectionHelper.visible ) selectionHelper.update();

    // A photo gets a frame of its own with the viewer chrome hidden. The normal
    // render below then overwrites it, so the widgets never blink off on screen
    // or in a video being recorded at the same time.
    if ( photoRequested ) {
        photoRequested = false;
        updateWidgetVisibility( true );
        renderFrame();
        takePhoto();
        updateWidgetVisibility();
    }

    renderFrame();

    recorder.update();

    if ( recorder.isRecording() ) {
        const elapsed = formatDuration( recorder.elapsedSeconds );
        // Only touch the DOM when the displayed value actually changes
        if ( elapsed !== recTimeLabel ) {
            recTimeLabel = elapsed;
            recTimeEl.textContent = elapsed;
        }
    }
}


function renderFrame() {
    if ( useComposer ) composer.render();
    else renderer.render( scene, camera );
}

function setBackgroundColor( hex ) {
    const color = new THREE.Color( hex );
    scene.background = color;
    if ( scene.fog ) scene.fog.color.copy( color );
}

function setLevels( levels ) {
    levelsPass.uniforms[ 'blackPoint' ].value = levels.blackPoint;
    levelsPass.uniforms[ 'whitePoint' ].value = levels.whitePoint;
    levelsPass.uniforms[ 'gamma' ].value = levels.gamma;

    // Neutral levels are a pass-through, so skip the composer entirely and draw
    // straight to the canvas: two fewer full-screen passes per frame, no
    // half-float buffers, and the renderer's own antialiasing is used.
    useComposer = levels.blackPoint !== 0 || levels.whitePoint !== 1 || levels.gamma !== 1;
}

/**
 * Viewer chrome — the grid, the transform gizmo and the selection bounding box
 * — is only shown alongside the menu. Flight mode gets an unobstructed view, so
 * nothing captured during it has widgets drawn over it; photos hide it in
 * either mode by passing `locked = true` for their frame. The recording HUD is
 * deliberately exempt: it is the only signal that a take is running, and being
 * plain DOM it never reaches the captured video anyway.
 */
function updateWidgetVisibility( locked = controls.isLocked ) {
    const showWidgets = !locked;

    if ( gridHelper ) gridHelper.visible = showWidgets && loadedModels.length === 0;
    if ( transformControl ) transformControl.visible = showWidgets && transformControl.object !== undefined;
    if ( selectionHelper ) selectionHelper.visible = showWidgets;
}

function onRecorderStateChange( state ) {
    updateRecorderHud( state );
    applyCaptureRenderScale();
}

/**
 * Drop the render resolution to the capture bounds while a take is armed or
 * running, and restore the display's own pixel ratio afterwards.
 */
function applyCaptureRenderScale() {
    const capturing = MATCH_RENDER_SCALE_TO_CAPTURE && recorder && recorder.state !== 'idle';

    const ratio = capturing
        ? Math.min( window.devicePixelRatio,
                    recorder.maxWidth / window.innerWidth,
                    recorder.maxHeight / window.innerHeight )
        : window.devicePixelRatio;

    if ( ratio === currentPixelRatio ) return;
    currentPixelRatio = ratio;

    renderer.setPixelRatio( ratio );
    composer.setPixelRatio( ratio );
    composer.setSize( window.innerWidth, window.innerHeight );
}

function updateRecorderHud( state ) {
    const countingDown = state === 'countdown';
    const recording = state === 'recording';

    countdownEl.style.display = countingDown ? 'block' : 'none';
    recIndicatorEl.style.display = recording ? 'flex' : 'none';

    if ( countingDown ) countdownEl.textContent = recorder.countdownRemaining;
    if ( recording ) {
        recTimeLabel = formatDuration( 0 );
        recTimeEl.textContent = recTimeLabel;
    }
}

/**
 * Save the frame that was just rendered as a PNG. Must run straight after the
 * render: without `preserveDrawingBuffer` the canvas is only readable until the
 * browser composites it. The flash is plain DOM laid over the canvas, so it
 * never reaches the image (or a video being recorded at the same time).
 */
function takePhoto() {
    const timestamp = new Date().toISOString().replace( /[:.]/g, '-' );

    // toBlob copies the pixels synchronously; only the PNG encode is deferred
    renderer.domElement.toBlob( ( blob ) => {
        if ( !blob ) {
            console.error( 'Failed to capture photo' );
            return;
        }
        const filename = `photo_${timestamp}.png`;
        downloadBlob( blob, filename );
        console.log( `Downloaded: ${filename}` );
    }, 'image/png' );

    flashEl.animate( [ { opacity: 1 }, { opacity: 0 } ], { duration: 500, easing: 'ease-out' } );
}

function downloadBlob( blob, filename ) {
    const url = URL.createObjectURL( blob );
    const link = document.createElement( 'a' );
    link.style.display = 'none';
    link.href = url;
    link.download = filename;
    document.body.appendChild( link );
    link.click();
    document.body.removeChild( link );
    URL.revokeObjectURL( url );
}

function formatDuration( seconds ) {
    const total = Math.floor( seconds );
    const mins = Math.floor( total / 60 );
    const secs = total % 60;
    return `${mins}:${String( secs ).padStart( 2, '0' )}`;
}

function selectNode( node ) {
    // Remove previous highlight
    if ( selectionHelper ) {
        scene.remove( selectionHelper );
        selectionHelper.dispose();
        selectionHelper = null;
    }

    selectedNode = node;

    if ( !node ) {
        console.log( 'Scene graph: deselected' );
        return;
    }

    // Add a wireframe bounding box highlight
    selectionHelper = new THREE.BoxHelper( node, 0x00ff00 );
    scene.add( selectionHelper );

    const nodeName = node.name || '(unnamed)';
    const nodeType = node.type;
    const childCount = node.children ? node.children.length : 0;
    console.log( `Scene graph: selected "${nodeName}" [${nodeType}] — ${childCount} children` );

    // Attach transform controls to this node
    transformControl.attach( node );

    // attach() forces the gizmo visible; keep it consistent with the mode
    updateWidgetVisibility();
}

function navigateSceneGraph( direction ) {
    // If nothing selected, start from the first loaded model root
    if ( !selectedNode ) {
        if ( loadedModels.length > 0 ) {
            selectNode( loadedModels[0] );
        }
        return;
    }

    const node = selectedNode;

    switch ( direction ) {
        case 'parent': {
            if ( node.parent && node.parent !== scene ) {
                selectNode( node.parent );
            } else {
                console.log( 'Scene graph: already at root' );
            }
            break;
        }
        case 'child': {
            // Filter out non-user children (helpers, etc.)
            const userChildren = node.children.filter( c =>
                !(c instanceof THREE.BoxHelper) &&
                !(c.isTransformControlsRoot) &&
                c !== selectionHelper
            );
            if ( userChildren.length > 0 ) {
                selectNode( userChildren[0] );
            } else {
                console.log( 'Scene graph: no children' );
            }
            break;
        }
        case 'prevSibling':
        case 'nextSibling': {
            if ( !node.parent ) {
                console.log( 'Scene graph: no parent, cannot navigate siblings' );
                return;
            }
            const siblings = node.parent.children.filter( c =>
                !(c instanceof THREE.BoxHelper) &&
                !(c.isTransformControlsRoot) &&
                c !== selectionHelper
            );
            const idx = siblings.indexOf( node );
            if ( idx === -1 ) return;

            if ( direction === 'prevSibling' ) {
                if ( idx > 0 ) {
                    selectNode( siblings[idx - 1] );
                } else {
                    console.log( 'Scene graph: no previous sibling' );
                }
            } else {
                if ( idx < siblings.length - 1 ) {
                    selectNode( siblings[idx + 1] );
                } else {
                    console.log( 'Scene graph: no next sibling' );
                }
            }
            break;
        }
    }
}

/**
 * Snapshot of everything the viewer owns that isn't part of the scene graph:
 * the background colour, the levels adjustment and where the player is standing.
 */
function captureViewerState() {
    return {
        version: 1,
        background: palette.background,
        levels: { ...palette.levels },
        player: {
            position: camera.position.toArray(),
            quaternion: camera.quaternion.toArray(),
            fov: camera.fov
        }
    };
}

/**
 * Restore a snapshot read back out of a .glb. Every field is optional and
 * validated — the file may have been written by hand or by an older build.
 */
function applyViewerState( state ) {
    if ( !state || typeof state !== 'object' ) return false;

    if ( typeof state.background === 'string' && /^#[0-9a-f]{6}$/i.test( state.background ) ) {
        palette.setBackground( state.background.toLowerCase() );
    }

    if ( state.levels && typeof state.levels === 'object' ) {
        const levels = {};
        for ( const key of [ 'blackPoint', 'whitePoint', 'gamma' ] ) {
            if ( Number.isFinite( state.levels[ key ] ) ) levels[ key ] = state.levels[ key ];
        }
        palette.setLevels( levels );
    }

    const player = state.player;
    if ( player && typeof player === 'object' ) {
        if ( Array.isArray( player.position ) && player.position.length === 3 ) {
            camera.position.fromArray( player.position );
        }
        if ( Array.isArray( player.quaternion ) && player.quaternion.length === 4 ) {
            // PointerLockControls re-reads the camera quaternion on each mouse
            // move, so it picks up from the restored orientation.
            camera.quaternion.fromArray( player.quaternion );
        }
        if ( Number.isFinite( player.fov ) ) {
            camera.fov = player.fov;
            camera.updateProjectionMatrix();
        }
    }

    console.log( 'Viewer state restored from .glb' );
    return true;
}

function exportScene() {
    const exporter = new GLTFExporter();

    // Written to the exported scene's `extras`
    scene.userData[ VIEWER_STATE_KEY ] = captureViewerState();

    // The player camera is part of the scene graph (PointerLockControls drives
    // it in place), so the exporter would emit it as a glTF camera node — and
    // since a loaded model keeps that node, a save -> load -> save cycle stacks
    // up one camera per round trip. The pose travels in `extras` instead. The
    // viewer's own lights stack up the same way, brightening the scene each
    // time. Hide both and let the exporter's `onlyVisible` option skip them.
    const viewerObjects = [ camera, ...viewerLights ];
    viewerObjects.forEach( ( object ) => { object.visible = false; } );

    exporter.parse(
        scene,
        function ( gltf ) {
            const blob = new Blob( [ gltf ], { type: 'application/octet-stream' } );
            const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
            downloadBlob( blob, `scene_${timestamp}.glb` );
        },
        function ( error ) {
            console.error( 'An error happened during parsing', error );
            alert('Error exporting scene');
        },
        { binary: true }
    );

    // The exporter walks the scene graph before parse() returns; only encoding
    // textures and assembling the file is asynchronous. Showing the lights again
    // here rather than in the callbacks means no frame is drawn without them.
    viewerObjects.forEach( ( object ) => { object.visible = true; } );
}

function deleteSelectedNode() {
    if ( !selectedNode ) return;
    
    // Only allow deleting loaded models or their children
    let modelRoot = selectedNode;
    while (modelRoot.parent && !loadedModels.includes(modelRoot)) {
        modelRoot = modelRoot.parent;
    }
    
    if ( !loadedModels.includes(modelRoot) ) {
        console.log("Cannot delete non-model objects.");
        return; 
    }

    const nodeName = selectedNode.name || 'this object';
    if ( confirm(`Are you sure you want to delete "${nodeName}"?`) ) {
        // Detach transform controls
        transformControl.detach();
        
        // Remove from parent
        if ( selectedNode.parent ) {
            selectedNode.parent.remove( selectedNode );
        }
        
        // If it was a root model, remove from loadedModels array
        const index = loadedModels.indexOf( selectedNode );
        if ( index !== -1 ) {
            loadedModels.splice( index, 1 );
        }

        // Clean up resources (geometry, materials) recursively
        selectedNode.traverse((child) => {
            if (child.isMesh) {
                if (child.geometry) child.geometry.dispose();
                if (child.material) {
                    if (Array.isArray(child.material)) {
                        child.material.forEach(m => m.dispose());
                    } else {
                        child.material.dispose();
                    }
                }
            }
        });
        
        // Clear selection
        selectNode( null );
    }
}
