/* Three.js stage: a Quectel Pi M2 board.
 * The board rotates with the fused quaternion; the base ring and grid stay
 * fixed so tilt is easy to read. */
(function () {
  "use strict";

  if (THREE.ColorManagement) {
    // Hex colours in this file are authored in sRGB, like CSS.
    THREE.ColorManagement.legacyMode = false;
  }

  const DEG = Math.PI / 180;
  const C_YAW_TO_THREE = new THREE.Quaternion().setFromAxisAngle(
    new THREE.Vector3(1, 0, 0),
    -Math.PI / 2
  );

  // Register both photographs to the STEP board using its four mounting-hole
  // centres (3.45/61.45 mm in X, 52.55/3.55 mm in Y). The bottom photograph
  // was taken from below, so its X pixel coordinates run in the opposite order.
  function photoMap(width, height, leftX, rightX, topY, bottomY) {
    const pxPerMm = (rightX - leftX) / 58;
    const pyPerMm = (bottomY - topY) / 49;
    return new THREE.Vector4(
      (leftX + (42.5 - 3.45) * pxPerMm) / width,
      10 * pxPerMm / width,
      1 - (topY + (52.55 - 28) * pyPerMm) / height,
      10 * pyPerMm / height
    );
  }

  // Hole centres measured from the user's new, square-on Top and Bottom photos.
  const TOP_PHOTO_MAP = photoMap(1536, 1024, 76.4, 1084.3, 72.2, 927.0);
  const BOTTOM_PHOTO_MAP = photoMap(1537, 1023, 1443.3, 495.0, 65.1, 893.0);

  // Raised parts in the photograph have a different apparent footprint from
  // their PCB mounting points. Register their visible top faces separately.
  function topPartPhotoMap(x0, x1, y0, y1, left, right, top, bottom) {
    const uScale = (right - left) / (1536 * (x1 - x0));
    const vScale = (bottom - top) / (1024 * (y1 - y0));
    return new THREE.Vector4(
      left / 1536 - x0 * uScale, uScale,
      1 - bottom / 1024 - y0 * vScale, vScale
    );
  }
  const RF_TOP_MAP = topPartPhotoMap(-3.0375, -1.9825, 0.6725, 1.7275,
                                      220, 410, 185, 385);
  const SD_TOP_MAP = topPartPhotoMap(-0.7455, 0.717, 0.26515, 1.51015,
                                      635, 870, 225, 490);

  // Sample a bright neutral metal patch in the new top photograph for the
  // Type-C, HDMI, and audio-jack metal surfaces.
  function socketPhotoMap(left, right, front, back) {
    const u0 = 1250 / 1536;
    const u1 = 1430 / 1536;
    const v0 = 1 - 240 / 1024;
    const v1 = 1 - 90 / 1024;
    const du = (u1 - u0) / (right - left);
    const dv = (v1 - v0) / (back - front);
    return new THREE.Vector4(u0 - left * du, du, v0 - front * dv, dv);
  }

  const TYPEC_TOP_MAP = socketPhotoMap(-3.59, -2.48, -2.88, -2.11);
  const HDMI_TOP_MAP = socketPhotoMap(-2.15, -0.41, -3.08, -1.87);
  const AUDIO_TOP_MAP = socketPhotoMap(-0.37, 0.37, -0.145, 0.145);

  function clamp(value, low, high) {
    return value < low ? low : value > high ? high : value;
  }

  function roundedRectShape(width, height, radius) {
    const shape = new THREE.Shape();
    const x = -width / 2;
    const y = -height / 2;
    const r = Math.min(radius, width / 2, height / 2);
    shape.moveTo(x + r, y);
    shape.lineTo(x + width - r, y);
    shape.quadraticCurveTo(x + width, y, x + width, y + r);
    shape.lineTo(x + width, y + height - r);
    shape.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
    shape.lineTo(x + r, y + height);
    shape.quadraticCurveTo(x, y + height, x, y + height - r);
    shape.lineTo(x, y + r);
    shape.quadraticCurveTo(x, y, x + r, y);
    shape.closePath();
    return shape;
  }

  function box(width, height, depth, material) {
    return new THREE.Mesh(new THREE.BoxGeometry(width, height, depth), material);
  }

  function canvasTexture(width, height, draw) {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    draw(ctx, width, height);
    const texture = new THREE.CanvasTexture(canvas);
    texture.encoding = THREE.sRGBEncoding;
    texture.anisotropy = 4;
    return texture;
  }

  function textSprite(text, color, scale) {
    const texture = canvasTexture(256, 96, (ctx, w, h) => {
      ctx.clearRect(0, 0, w, h);
      ctx.fillStyle = color;
      ctx.font = '600 54px "Segoe UI", Arial, sans-serif';
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(text, w / 2, h / 2);
    });
    const material = new THREE.SpriteMaterial({
      map: texture,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      toneMapped: false,
    });
    const sprite = new THREE.Sprite(material);
    sprite.scale.set(scale || 1.1, (scale || 1.1) * 0.42, 1);
    return sprite;
  }

  class AttitudeScene {
    constructor(canvas) {
      this.canvas = canvas;
      this.available = false;
      this.width = 1;
      this.height = 1;
      this.frameTimes = [];
      this.theta = 0.0;
      this.phi = 0.46;
      this.radius = 15.5;
      this.thetaTarget = this.theta;
      this.phiTarget = this.phi;
      this.radiusTarget = this.radius;
      this.pointers = new Map();
      this.lastPointerDistance = 0;
      this.targetQuaternion = new THREE.Quaternion();
      this.headingAngle = 0;
      this.headingTarget = 0;

      try {
        this.renderer = new THREE.WebGLRenderer({
          canvas,
          antialias: true,
          alpha: true,
          powerPreference: "high-performance",
        });
      } catch (error) {
        this.error = error;
        console.error("AttitudeScene renderer failed", error);
        return;
      }

      try {
        this.renderer.setClearColor(0x000000, 0);
        this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
        this.renderer.outputEncoding = THREE.sRGBEncoding;
        this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
        this.renderer.toneMappingExposure = 1.0;
        this.renderer.shadowMap.enabled = true;
        this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;

        this.scene = new THREE.Scene();
        this.camera = new THREE.PerspectiveCamera(36, 1, 0.1, 200);
        this.cameraTarget = new THREE.Vector3(0, 0.1, 0);

        this.buildLights();
        this.buildStage();
        this.buildBoard();
        this.loadCadModel();

        this.updateCamera();
        this.bindControls();
        this.available = true;
        this.resize();
      } catch (error) {
        this.error = error;
        this.available = false;
        console.error("AttitudeScene build failed", error);
      }
    }

    // ---------------------------------------------------------------- lights
    buildLights() {
      const hemi = new THREE.HemisphereLight(0xe5edf2, 0x20252b, 0.68);
      this.scene.add(hemi);

      const key = new THREE.DirectionalLight(0xffffff, 1.65);
      key.position.set(10, 17, 12);
      key.castShadow = true;
      key.shadow.mapSize.set(1024, 1024);
      key.shadow.camera.left = -15;
      key.shadow.camera.right = 15;
      key.shadow.camera.top = 15;
      key.shadow.camera.bottom = -15;
      key.shadow.camera.near = 1;
      key.shadow.camera.far = 55;
      key.shadow.bias = -0.0006;
      key.shadow.normalBias = 0.02;
      this.scene.add(key);

      const rim = new THREE.DirectionalLight(0xd8e3e9, 0.58);
      rim.position.set(-12, 8, -10);
      this.scene.add(rim);

      const warm = new THREE.DirectionalLight(0xffc98a, 0.28);
      warm.position.set(4, -6, -12);
      this.scene.add(warm);

      const under = new THREE.PointLight(0xb9c8cf, 0.22, 30, 2);
      under.position.set(0, -3.2, 5);
      this.scene.add(under);
      this.underLight = under;
    }

    // ---------------------------------------------------------------- stage
    buildStage() {
      const shadow = new THREE.Mesh(
        new THREE.PlaneGeometry(60, 60),
        new THREE.ShadowMaterial({ color: 0x000000, opacity: 0.3 })
      );
      shadow.rotation.x = -Math.PI / 2;
      shadow.position.y = -3.62;
      shadow.receiveShadow = true;
      this.scene.add(shadow);

      const grid = new THREE.GridHelper(36, 36, 0x2f5a7a, 0x172b40);
      grid.position.y = -3.6;
      grid.material.transparent = true;
      grid.material.opacity = 0.34;
      grid.material.depthWrite = false;
      this.scene.add(grid);

      const ringMaterial = new THREE.MeshBasicMaterial({
        color: 0x46d8ff,
        transparent: true,
        opacity: 0.34,
        side: THREE.DoubleSide,
        depthWrite: false,
        toneMapped: false,
      });
      const ring = new THREE.Mesh(new THREE.RingGeometry(5.0, 5.04, 144), ringMaterial);
      ring.rotation.x = -Math.PI / 2;
      ring.position.y = -3.56;
      this.scene.add(ring);

      const faintRing = new THREE.Mesh(
        new THREE.RingGeometry(6.0, 6.03, 144),
        new THREE.MeshBasicMaterial({
          color: 0x46d8ff,
          transparent: true,
          opacity: 0.1,
          side: THREE.DoubleSide,
          depthWrite: false,
          toneMapped: false,
        })
      );
      faintRing.rotation.x = -Math.PI / 2;
      faintRing.position.y = -3.56;
      this.scene.add(faintRing);

      // Tick marks every 15° on the fixed base ring.
      const tickMaterial = new THREE.MeshBasicMaterial({
        color: 0x7ad7ef,
        transparent: true,
        opacity: 0.36,
        toneMapped: false,
      });
      const tickGeometry = new THREE.BoxGeometry(0.035, 0.02, 0.42);
      for (let index = 0; index < 24; index += 1) {
        const angle = (index * 15) * DEG;
        const major = index % 6 === 0;
        const tick = new THREE.Mesh(tickGeometry, tickMaterial);
        const radius = 5.3;
        tick.position.set(Math.cos(angle) * radius, -3.55, -Math.sin(angle) * radius);
        tick.rotation.y = angle;
        tick.scale.z = major ? 1.7 : 0.8;
        tick.scale.x = major ? 1.5 : 1;
        this.scene.add(tick);
      }

      // Heading pointer: rotates around the fixed ring with yaw only.
      this.headingGroup = new THREE.Group();
      this.headingGroup.position.y = -3.48;
      // The only motion direction arrow is the upper-left MOTION HUD.
      this.headingGroup.visible = false;
      this.scene.add(this.headingGroup);

      const pointerMaterial = new THREE.MeshBasicMaterial({
        color: 0xffc45a,
        transparent: true,
        opacity: 0.95,
        toneMapped: false,
      });
      const pointer = new THREE.Mesh(new THREE.ConeGeometry(0.2, 0.62, 4), pointerMaterial);
      pointer.rotation.z = Math.PI / 2;
      pointer.position.set(5.62, 0, 0);
      this.headingGroup.add(pointer);

      const pointerLine = new THREE.Mesh(
        new THREE.BoxGeometry(1.1, 0.025, 0.045),
        new THREE.MeshBasicMaterial({
          color: 0xffc45a,
          transparent: true,
          opacity: 0.55,
          toneMapped: false,
        })
      );
      pointerLine.position.set(5.02, 0, 0);
      this.headingGroup.add(pointerLine);
    }

    // ---------------------------------------------------------------- board
    buildBoard() {
      this.board = new THREE.Group();
      this.scene.add(this.board);
      this.fallbackBoard = new THREE.Group();
      this.board.add(this.fallbackBoard);
      // Show the photo board only if loading the CAD model fails. Displaying it
      // during the GLB fetch makes the board visibly jump from flat to 3D.
      this.fallbackBoard.visible = false;

      const pcbMaterial = new THREE.MeshStandardMaterial({
        color: 0x0b2a25,
        roughness: 0.58,
        metalness: 0.32,
      });
      const pcbShape = roundedRectShape(8.5, 5.6, 0.22);
      const pcbGeometry = new THREE.ExtrudeGeometry(pcbShape, {
        depth: 0.16,
        bevelEnabled: true,
        bevelSize: 0.025,
        bevelThickness: 0.02,
        bevelSegments: 2,
        curveSegments: 10,
      });
      pcbGeometry.translate(0, 0, -0.08);
      const pcb = new THREE.Mesh(pcbGeometry, pcbMaterial);
      pcb.castShadow = true;
      pcb.receiveShadow = true;
      this.fallbackBoard.add(pcb);

      const edge = new THREE.LineSegments(
        new THREE.EdgesGeometry(pcbGeometry, 32),
        new THREE.LineBasicMaterial({
          color: 0x2e7b70,
          transparent: true,
          opacity: 0.32,
        })
      );
      this.fallbackBoard.add(edge);

      // Top view of the real Quectel Pi M2 (OSM610ZAP V1.2), supplied by the user.
      // The PCB slab underneath gives the photo fallback thickness and shadow.
      const topMaterial = new THREE.MeshBasicMaterial({
        color: 0x0b2a25,
        transparent: true,
        depthWrite: false,
        toneMapped: false,
      });
      const top = new THREE.Mesh(new THREE.PlaneGeometry(8.46, 5.56), topMaterial);
      top.position.z = 0.128;
      this.fallbackBoard.add(top);
      this.fallbackTopMaterial = topMaterial;

      // Underside of the same board. The photo is taken from below, so the
      // plane is turned to face down; it becomes visible when the board rolls
      // far enough to expose its bottom.
      const bottomMaterial = new THREE.MeshBasicMaterial({
        color: 0x0b2a25,
        transparent: true,
        depthWrite: false,
        toneMapped: false,
      });
      const bottom = new THREE.Mesh(new THREE.PlaneGeometry(8.46, 5.56), bottomMaterial);
      bottom.position.z = -0.128;
      bottom.rotation.y = Math.PI;
      this.fallbackBoard.add(bottom);
      this.fallbackBottomMaterial = bottomMaterial;
    }

    maskFallbackPhoto(texture, holes) {
      const source = texture.image;
      const canvas = document.createElement("canvas");
      canvas.width = source.naturalWidth || source.width;
      canvas.height = source.naturalHeight || source.height;
      const context = canvas.getContext("2d");
      context.drawImage(source, 0, 0);
      const image = context.getImageData(0, 0, canvas.width, canvas.height);
      const pixels = image.data;
      const width = canvas.width;
      const height = canvas.height;
      const seen = new Uint8Array(width * height);
      const queue = new Int32Array(width * height);
      let tail = 0;
      const addWhite = (index) => {
        if (seen[index]) return;
        const offset = index * 4;
        if (pixels[offset] < 244 || pixels[offset + 1] < 244
          || pixels[offset + 2] < 244) return;
        seen[index] = 1;
        queue[tail++] = index;
      };
      for (let x = 0; x < width; x += 1) {
        addWhite(x);
        addWhite((height - 1) * width + x);
      }
      for (let y = 0; y < height; y += 1) {
        addWhite(y * width);
        addWhite(y * width + width - 1);
      }
      for (const [x, y] of holes) addWhite(Math.round(y) * width + Math.round(x));
      let head = 0;
      while (head < tail) {
        const index = queue[head++];
        pixels[index * 4 + 3] = 0;
        const x = index % width;
        if (x > 0) addWhite(index - 1);
        if (x + 1 < width) addWhite(index + 1);
        if (index >= width) addWhite(index - width);
        if (index + width < width * height) addWhite(index + width);
      }
      context.putImageData(image, 0, 0);
      const masked = new THREE.CanvasTexture(canvas);
      masked.encoding = THREE.sRGBEncoding;
      masked.anisotropy = this.renderer.capabilities.getMaxAnisotropy();
      texture.dispose();
      return masked;
    }

    showFallbackBoard() {
      this.fallbackBoard.visible = true;
      if (this.fallbackPhotosRequested) return;
      this.fallbackPhotosRequested = true;
      const loader = new THREE.TextureLoader();
      for (const [url, material, holes] of [
        ["/assets/m2-board-top-aligned.webp", this.fallbackTopMaterial,
          [[76, 72], [1084, 72], [76, 927], [1084, 927]]],
        ["/assets/m2-board-bottom-aligned.webp", this.fallbackBottomMaterial,
          [[495, 65], [1443, 65], [495, 893], [1443, 893]]],
      ]) {
        loader.load(url, (texture) => {
          try {
            material.map = this.maskFallbackPhoto(texture, holes);
            material.color.set(0xffffff);
            material.needsUpdate = true;
          } catch (error) {
            console.warn("Fallback photo mask unavailable", error);
            material.map = texture;
            material.color.set(0xffffff);
            material.needsUpdate = true;
          }
        });
      }
    }

    loadCadModel() {
      const loading = document.getElementById("board-loading");
      const finishLoading = () => {
        if (loading) loading.hidden = true;
      };
      if (!THREE.GLTFLoader) {
        this.showFallbackBoard();
        finishLoading();
        return;
      }
      const hint = document.getElementById("stage-hint");
      if (hint) hint.textContent = "Loading 3D board · drag to orbit";
      new THREE.GLTFLoader().load(
        "/assets/qsm610zap-detailed.glb",
        (gltf) => {
          const model = gltf.scene;
          model.visible = false;
          model.traverse((part) => {
            if (!part.isMesh) return;
            if (!part.geometry.getAttribute("normal")) {
              part.geometry.computeVertexNormals();
            }
            // Limit the shadow pass to the PCB and larger connector shells.
            part.castShadow = /CAD FreeCAD 0|CAD FreeCAD 6|CAD Type-C|CAD HDMI/.test(part.material.name);
            part.receiveShadow = true;
          });
          this.board.add(model);
          this.addUsb3Inserts(model);
          this.addFrontApertures(model);
          this.addSideDetails(model);
          this.addSwitchLegend(model);
          this.addAudioJackDetails(model);
          if (hint) hint.textContent = "Adding board photo details";
          this.applyCadPhotos(model).then(() => {
            model.visible = true;
            finishLoading();
            if (hint) hint.textContent = "Drag to orbit · move board for motion";
          }).catch((error) => {
            console.warn("Board photos unavailable; using CAD colours", error);
            model.visible = true;
            finishLoading();
            if (hint) hint.textContent = "Drag to orbit · CAD board";
          });
        },
        undefined,
        (error) => {
          console.warn("CAD model unavailable; using board preview", error);
          this.showFallbackBoard();
          finishLoading();
          if (hint) hint.textContent = "Drag to orbit · board preview";
        }
      );
    }

    addUsb3Inserts(model) {
      // The STEP assembly has two dual USB-A sockets. Their existing plastic
      // tongues are uncoloured; place blue covers directly over those solids.
      // Dimensions below are in the STEP coordinate system (millimetres).
      const toScene = (value, centre) => (value - centre) * 0.1;
      const bluePlastic = new THREE.MeshStandardMaterial({
        color: 0x0877c9,
        roughness: 0.68,
        metalness: 0.0,
      });
      const contacts = new THREE.MeshStandardMaterial({
        color: 0xc5a56a,
        roughness: 0.36,
        metalness: 0.78,
      });
      const insertLength = 10.15; // x = 77.80 ... 87.95, recessed in the shell
      const insertWidth = 10.3;
      const insertHeight = 1.50;
      const bodyGeometry = new THREE.BoxGeometry(
        insertLength * 0.1, insertWidth * 0.1, insertHeight * 0.1
      );
      const contactGeometry = new THREE.BoxGeometry(1.5 * 0.1, 0.48 * 0.1, 0.025);

      for (const y of [9, 27]) {
        for (const z of [6.9, 15.4]) {
          const tongue = new THREE.Mesh(bodyGeometry, bluePlastic);
          tongue.userData.skipPhotoProjection = true;
          tongue.position.set(toScene(82.875, 42.5), toScene(y, 28), toScene(z, 0.8));
          model.add(tongue);

          // Four exposed contacts remain visible against the blue insulator.
          for (const offset of [-3.45, -1.15, 1.15, 3.45]) {
            const pad = new THREE.Mesh(contactGeometry, contacts);
            pad.userData.skipPhotoProjection = true;
            pad.position.set(toScene(85.9, 42.5), toScene(y + offset, 28),
                             toScene(z + insertHeight / 2, 0.8) + 0.014);
            model.add(pad);
          }
        }
      }
    }

    addFrontApertures(model) {
      // Keep the original FreeCAD socket shells, but darken their recessed
      // openings so the Type-C oval and HDMI trapezoid read from the side.
      const cavity = new THREE.MeshStandardMaterial({
        color: 0x101519, metalness: 0.03, roughness: 0.88,
        side: THREE.DoubleSide,
      });
      const tongue = new THREE.MeshStandardMaterial({
        color: 0x42494d, metalness: 0.08, roughness: 0.78,
        side: THREE.DoubleSide,
      });
      const contacts = new THREE.MeshStandardMaterial({
        color: 0xb8a17b, metalness: 0.78, roughness: 0.35,
        side: THREE.DoubleSide,
      });
      const addFace = (shape, x, y, z) => {
        const face = new THREE.Mesh(new THREE.ShapeGeometry(shape), cavity);
        face.rotation.x = Math.PI / 2;
        face.position.set(x, y, z);
        face.userData.skipPhotoProjection = true;
        model.add(face);
      };
      const addDetail = (width, height, x, y, z, material) => {
        const detail = new THREE.Mesh(new THREE.PlaneGeometry(width, height), material);
        detail.rotation.x = Math.PI / 2;
        detail.position.set(x, y, z);
        detail.userData.skipPhotoProjection = true;
        model.add(detail);
      };

      // Coordinates are in the centred scene frame of the optimized GLB.
      addFace(roundedRectShape(0.78, 0.16, 0.075), -3.04, -2.89, 0.22);
      addDetail(0.58, 0.045, -3.04, -2.895, 0.205, tongue);
      for (const offset of [-0.23, -0.14, -0.05, 0.05, 0.14, 0.23]) {
        addDetail(0.025, 0.012, -3.04 + offset, -2.90, 0.235, contacts);
      }

      const hdmi = new THREE.Shape();
      hdmi.moveTo(-0.48, -0.13);
      hdmi.lineTo(0.48, -0.13);
      hdmi.lineTo(0.56, -0.04);
      hdmi.lineTo(0.56, 0.12);
      hdmi.lineTo(-0.56, 0.12);
      hdmi.lineTo(-0.56, -0.04);
      hdmi.closePath();
      addFace(hdmi, -1.28, -3.09, 0.30);
      addDetail(0.83, 0.055, -1.28, -3.095, 0.27, tongue);
      for (let index = -4; index <= 4; index += 1) {
        addDetail(0.025, 0.012, -1.28 + index * 0.085,
                  -3.10, 0.305, contacts);
      }
    }

    addSideDetails(model) {
      // The two button plungers are white plastic all around, while their
      // square switch housings remain metal grey.
      const whitePlastic = new THREE.MeshBasicMaterial({
        color: 0xe6e5e1, side: THREE.DoubleSide,
      });
      const whitePlungerSide = new THREE.MeshStandardMaterial({
        color: 0xe6e5e1, metalness: 0, roughness: 0.78,
        side: THREE.DoubleSide,
      });
      const outward = new THREE.Matrix4().makeBasis(
        new THREE.Vector3(0, -1, 0),
        new THREE.Vector3(0, 0, 1),
        new THREE.Vector3(-1, 0, 0)
      );
      const addPanel = (geometry, x, y, z) => {
        const panel = new THREE.Mesh(geometry, whitePlastic);
        panel.quaternion.setFromRotationMatrix(outward);
        panel.position.set(x, y, z);
        panel.userData.skipPhotoProjection = true;
        model.add(panel);
      };

      for (const y of [-1.645, -1.005]) {
        const plunger = new THREE.Mesh(
          new THREE.CylinderGeometry(0.127, 0.127, 0.09, 32, 1, true),
          whitePlungerSide
        );
        plunger.rotation.z = Math.PI / 2;
        plunger.position.set(-4.25, y, 0.25);
        plunger.userData.skipPhotoProjection = true;
        model.add(plunger);
        addPanel(new THREE.CircleGeometry(0.127, 32), -4.298, y, 0.25);
      }
      // CAM1's upper flip lock is black plastic. The CAD export gives this
      // raised bar the connector's grey metal finish in side views.
      const cam1Lock = new THREE.Mesh(
        new THREE.BoxGeometry(0.18, 1.29, 0.125),
        new THREE.MeshStandardMaterial({
          color: 0x17191a, metalness: 0.02, roughness: 0.84,
        })
      );
      cam1Lock.position.set(-4.07, 0.11, 0.4695);
      cam1Lock.userData.skipPhotoProjection = true;
      model.add(cam1Lock);
      addPanel(new THREE.PlaneGeometry(1.08, 0.22), -4.147, 0.11, 0.305);

    }

    addSwitchLegend(model) {
      // The photographed ON legend straddles the raised CAD switch and gets
      // cut by its side wall. Place the marking on the switch's top surface.
      const legend = canvasTexture(256, 128, (ctx, width, height) => {
        ctx.fillStyle = "#0b0d0e";
        ctx.fillRect(0, 0, width, height);
        ctx.fillStyle = "#f1f2ee";
        ctx.font = '700 94px Arial, sans-serif';
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("ON", width / 2, height / 2 + 4);
      });
      const badge = new THREE.Mesh(
        new THREE.PlaneGeometry(0.25, 0.14),
        new THREE.MeshBasicMaterial({ map: legend, side: THREE.DoubleSide, toneMapped: false })
      );
      badge.position.set(-3.56, -0.875, 0.45);
      badge.userData.skipPhotoProjection = true;
      model.add(badge);
    }

    addAudioJackDetails(model) {
      // Match the upright jack: plain black body, silver front bracket and a
      // black cylindrical socket pointing out through the front board edge.
      const plastic = new THREE.MeshStandardMaterial({
        color: 0x111315, metalness: 0.02, roughness: 0.86,
        side: THREE.DoubleSide,
      });
      const innerPlastic = new THREE.MeshBasicMaterial({
        color: 0x020303, side: THREE.DoubleSide,
      });
      let typeCShell = null;
      model.traverse((part) => {
        if (part.isMesh && part.material.name === "CAD Type-C" && !typeCShell) {
          typeCShell = part.material;
        }
      });
      const socketMetal = typeCShell ? typeCShell.clone() : new THREE.MeshStandardMaterial({
        color: 0x9ca5aa, metalness: 0.55, roughness: 0.38,
        side: THREE.DoubleSide,
      });
      socketMetal.name = "CAD Audio metal";
      const add = (geometry, material, x, y, z) => {
        const part = new THREE.Mesh(geometry, material);
        part.position.set(x, y, z);
        part.userData.skipPhotoProjection = material !== socketMetal;
        model.add(part);
        return part;
      };

      add(new THREE.ShapeGeometry(roundedRectShape(0.64, 0.97, 0.035)),
          innerPlastic, 1.05, -2.125, 0.573);
      add(new THREE.BoxGeometry(0.74, 0.29, 0.025), socketMetal, 1.05, -2.755, 0.56);
      for (const x of [0.69, 1.41]) {
        add(new THREE.BoxGeometry(0.035, 0.29, 0.33), socketMetal, x, -2.755, 0.38);
      }
      add(new THREE.BoxGeometry(0.74, 0.025, 0.34), socketMetal, 1.05, -2.912, 0.37);

      add(new THREE.CylinderGeometry(0.28, 0.28, 0.24, 40, 1, true),
          plastic, 1.05, -3.04, 0.32);
      add(new THREE.CylinderGeometry(0.19, 0.19, 0.24, 40, 1, true),
          innerPlastic, 1.05, -3.04, 0.32);
      const rim = add(new THREE.RingGeometry(0.19, 0.28, 40),
                      plastic, 1.05, -3.162, 0.32);
      rim.rotation.x = Math.PI / 2;
      const recess = add(new THREE.CircleGeometry(0.19, 40),
                         innerPlastic, 1.05, -2.945, 0.32);
      recess.rotation.x = Math.PI / 2;
    }

    async applyCadPhotos(model) {
      const loader = new THREE.TextureLoader();
      const load = (url) => new Promise((resolve, reject) => {
        loader.load(url, resolve, undefined, reject);
      });
      const [topPhoto, bottomPhoto] = await Promise.all([
        load("/assets/m2-board-top-aligned.webp"),
        load("/assets/m2-board-bottom-aligned.webp"),
      ]);
      for (const photo of [topPhoto, bottomPhoto]) {
        photo.encoding = THREE.sRGBEncoding;
        photo.anisotropy = this.renderer.capabilities.getMaxAnisotropy();
        photo.minFilter = THREE.LinearMipmapLinearFilter;
        photo.needsUpdate = true;
      }

      model.traverse((part) => {
        if (!part.isMesh || part.userData.skipPhotoProjection) return;
        const material = part.material;
        // Preserve the black header housing and metal pins in side views.
        if (material.name === "CAD Header housing" || material.name === "CAD Header pins"
          || material.name === "CAD UART pins" || material.name === "CAD Audio jack"
          || material.name === "CAD FreeCAD 15" || material.name === "CAD FreeCAD 16") return;
        const typeC = material.name === "CAD Type-C";
        const hdmi = material.name === "CAD HDMI";
        const audioMetal = material.name === "CAD Audio metal";
        const socket = typeC || hdmi || audioMetal;
        const topCover = material.name === "CAD FreeCAD 8";
        const bottomCover = material.name === "CAD FreeCAD 4";
        const sdShell = material.name === "CAD FreeCAD 14";
        const pcbSurface = material.name === "CAD FreeCAD 0"
          || material.name === "CAD FreeCAD 1";
        material.onBeforeCompile = (shader) => {
          shader.uniforms.imuTopPhoto = { value: topPhoto };
          shader.uniforms.imuBottomPhoto = { value: bottomPhoto };
          shader.uniforms.imuTopMap = {
            value: typeC ? TYPEC_TOP_MAP : hdmi ? HDMI_TOP_MAP
              : audioMetal ? AUDIO_TOP_MAP : topCover ? RF_TOP_MAP
              : sdShell ? SD_TOP_MAP : TOP_PHOTO_MAP,
          };
          shader.uniforms.imuBottomMap = { value: BOTTOM_PHOTO_MAP };
          shader.uniforms.imuTopHeight = {
            value: typeC ? new THREE.Vector2(0.34, 0.395)
              : hdmi ? new THREE.Vector2(0.61, 0.68)
              : audioMetal ? new THREE.Vector2(-0.01, 0.012)
              : new THREE.Vector2(-100, -99),
          };
          shader.uniforms.imuTopEnabled = { value: bottomCover ? 0 : 1 };
          shader.uniforms.imuBottomEnabled = { value: socket || topCover ? 0 : 1 };
          shader.uniforms.imuCoverSide = { value: topCover || bottomCover ? 1 : 0 };
          shader.uniforms.imuPcbSurface = { value: pcbSurface ? 1 : 0 };
          shader.vertexShader = shader.vertexShader
            .replace("#include <common>", `#include <common>
              varying vec3 vCadPosition;
              varying vec3 vCadNormal;`)
            .replace("#include <begin_vertex>", `#include <begin_vertex>
              vCadPosition = position;
              vCadNormal = normal;`);
          shader.fragmentShader = shader.fragmentShader
            .replace("#include <common>", `#include <common>
              varying vec3 vCadPosition;
              varying vec3 vCadNormal;
              uniform sampler2D imuTopPhoto;
              uniform sampler2D imuBottomPhoto;
              uniform vec4 imuTopMap;
              uniform vec4 imuBottomMap;
              uniform vec2 imuTopHeight;
              uniform float imuTopEnabled;
              uniform float imuBottomEnabled;
              uniform float imuCoverSide;
              uniform float imuPcbSurface;`)
            .replace("#include <map_fragment>", `#include <map_fragment>
              float imuPhotoBlend = 0.0;
              vec3 imuSurfaceNormal = normalize(vCadNormal);
              vec2 imuTopUv = vec2(imuTopMap.x + imuTopMap.y * vCadPosition.x,
                                   imuTopMap.z + imuTopMap.w * vCadPosition.y);
              vec2 imuBottomUv = vec2(imuBottomMap.x + imuBottomMap.y * vCadPosition.x,
                                      imuBottomMap.z + imuBottomMap.w * vCadPosition.y);
              float imuTopFacing = mix(imuSurfaceNormal.z, abs(imuSurfaceNormal.z), imuCoverSide);
              float imuBottomFacing = mix(-imuSurfaceNormal.z, abs(imuSurfaceNormal.z), imuCoverSide);
              float imuTopFace = smoothstep(0.55, 0.88, imuTopFacing)
                               * smoothstep(imuTopHeight.x, imuTopHeight.y, vCadPosition.z)
                               * imuTopEnabled;
              float imuBottomFace = smoothstep(0.55, 0.88, imuBottomFacing)
                                  * imuBottomEnabled;
              float imuTopInside = step(0.0, imuTopUv.x) * step(imuTopUv.x, 1.0)
                                 * step(0.0, imuTopUv.y) * step(imuTopUv.y, 1.0);
              float imuBottomInside = step(0.0, imuBottomUv.x) * step(imuBottomUv.x, 1.0)
                                    * step(0.0, imuBottomUv.y) * step(imuBottomUv.y, 1.0);
              // Prefer a sharper mip level while keeping anisotropic filtering
              // for oblique views of the two source photographs.
              vec4 imuTopPixel = texture2D(imuTopPhoto, imuTopUv, -0.35);
              vec4 imuBottomPixel = texture2D(imuBottomPhoto, imuBottomUv, -0.35);
              // The source photo also prints ON onto the board beneath the
              // raised switch. Replace that small part of the photographed
              // black switch body; keep the separate PON PCB silkscreen.
              vec2 imuTopPx = vec2(imuTopUv.x * 1536.0,
                                   (1.0 - imuTopUv.y) * 1024.0);
              float imuOnInkArea = smoothstep(105.0, 107.0, imuTopPx.x)
                * (1.0 - smoothstep(150.0, 152.0, imuTopPx.x))
                * smoothstep(628.0, 630.0, imuTopPx.y)
                * (1.0 - smoothstep(656.0, 658.0, imuTopPx.y));
              if (imuOnInkArea > 0.0) {
                vec3 imuSwitchBlack = texture2D(imuTopPhoto,
                  vec2(130.0 / 1536.0, 1.0 - 630.0 / 1024.0)).rgb;
                imuTopPixel.rgb = mix(imuTopPixel.rgb, imuSwitchBlack, imuOnInkArea);
              }
              float imuTopBlend = imuTopFace * imuTopInside * imuTopPixel.a;
              float imuBottomBlend = imuBottomFace * imuBottomInside * imuBottomPixel.a;
              imuPhotoBlend = clamp(imuTopBlend + imuBottomBlend, 0.0, 1.0);
              vec3 imuPhotoColour = imuTopPixel.rgb * imuTopBlend
                                  + imuBottomPixel.rgb * imuBottomBlend;
              diffuseColor.rgb = mix(diffuseColor.rgb,
                                     imuPhotoColour / max(imuPhotoBlend, 0.001),
                                     imuPhotoBlend);`)
            .replace("#include <roughnessmap_fragment>", `#include <roughnessmap_fragment>
              roughnessFactor = mix(roughnessFactor, 0.86, imuPhotoBlend);`)
            .replace("#include <metalnessmap_fragment>", `#include <metalnessmap_fragment>
              metalnessFactor = mix(metalnessFactor, 0.06, imuPhotoBlend);`);
        };
        material.customProgramCacheKey = () => "imu-cad-photo-v12";
        material.needsUpdate = true;
      });
    }

    buildAxisTriad() {
      const originX = -3.85;
      const originY = -1.45;
      const length = 0.95;

      const makeAxis = (direction, color, label) => {
        const group = new THREE.Group();
        const shaft = new THREE.Mesh(
          new THREE.CylinderGeometry(0.022, 0.022, length * 0.72, 6),
          new THREE.MeshBasicMaterial({ color, toneMapped: false })
        );
        shaft.position.y = length * 0.36;
        group.add(shaft);
        const tip = new THREE.Mesh(
          new THREE.ConeGeometry(0.07, 0.22, 8),
          new THREE.MeshBasicMaterial({ color, toneMapped: false })
        );
        tip.position.y = length * 0.83;
        group.add(tip);
        const sprite = textSprite(label, color, 0.42);
        sprite.position.set(0, length + 0.15, 0);
        group.add(sprite);
        group.position.set(originX, originY, 0.2);
        group.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), direction);
        this.board.add(group);
      };

      makeAxis(new THREE.Vector3(1, 0, 0), "#ff6b81", "X");
      makeAxis(new THREE.Vector3(0, 1, 0), "#7ee787", "Y");
      makeAxis(new THREE.Vector3(0, 0, 1), "#5b8cff", "Z");
    }

    // ---------------------------------------------------------------- camera
    updateCamera() {
      const sinPhi = Math.sin(this.phi);
      const x = this.radius * sinPhi * Math.sin(this.theta);
      const y = this.radius * Math.cos(this.phi);
      const z = this.radius * sinPhi * Math.cos(this.theta);
      this.camera.position.set(x, y, z).add(this.cameraTarget);
      this.camera.lookAt(this.cameraTarget);
    }

    bindControls() {
      const canvas = this.canvas;

      const onPointerDown = (event) => {
        canvas.setPointerCapture(event.pointerId);
        this.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
        if (this.pointers.size === 2) {
          this.lastPointerDistance = this.pointerDistance();
        }
      };

      const onPointerMove = (event) => {
        const previous = this.pointers.get(event.pointerId);
        if (!previous) return;
        const dx = event.clientX - previous.x;
        const dy = event.clientY - previous.y;
        previous.x = event.clientX;
        previous.y = event.clientY;

        if (this.pointers.size === 1) {
          this.thetaTarget -= dx * 0.006;
          this.phiTarget = clamp(this.phiTarget - dy * 0.005, 0.25, 1.42);
        } else if (this.pointers.size === 2) {
          const distance = this.pointerDistance();
          if (this.lastPointerDistance > 0 && distance > 0) {
            this.radiusTarget = clamp(
              this.radiusTarget * (this.lastPointerDistance / distance),
              11.5,
              38
            );
          }
          this.lastPointerDistance = distance;
        }
      };

      const onPointerUp = (event) => {
        this.pointers.delete(event.pointerId);
        if (this.pointers.size < 2) this.lastPointerDistance = 0;
      };

      canvas.addEventListener("pointerdown", onPointerDown);
      canvas.addEventListener("pointermove", onPointerMove);
      canvas.addEventListener("pointerup", onPointerUp);
      canvas.addEventListener("pointercancel", onPointerUp);

      canvas.addEventListener(
        "wheel",
        (event) => {
          event.preventDefault();
          const scale = Math.exp(event.deltaY * 0.0012);
          this.radiusTarget = clamp(this.radiusTarget * scale, 11.5, 38);
        },
        { passive: false }
      );

      canvas.addEventListener("dblclick", () => this.resetCamera());
    }

    pointerDistance() {
      const values = Array.from(this.pointers.values());
      if (values.length < 2) return 0;
      return Math.hypot(values[0].x - values[1].x, values[0].y - values[1].y);
    }

    resetCamera() {
      this.thetaTarget = 0.0;
      this.phiTarget = 0.46;
      this.radiusTarget = 15.5;
    }

    // ---------------------------------------------------------------- api
    setAttitude(quaternion, yawDegrees) {
      this.targetQuaternion.set(quaternion[1], quaternion[2], quaternion[3], quaternion[0]);
      this.headingTarget = Number(yawDegrees) * DEG;
    }

    setOrientation(quaternion, yawDegrees) {
      this.targetQuaternion.copy(quaternion);
      this.headingTarget = Number(yawDegrees) * DEG;
    }

    resize() {
      if (!this.available) return;
      const rect = this.canvas.getBoundingClientRect();
      this.width = Math.max(1, rect.width);
      this.height = Math.max(1, rect.height);
      this.renderer.setSize(this.width, this.height, false);
      this.camera.aspect = this.width / this.height;
      this.camera.updateProjectionMatrix();
      this.radiusTarget = clamp(this.radiusTarget, 11.5, 38);
    }

    render(dt) {
      if (!this.available) return;

      const ease = 1 - Math.exp(-Math.max(0.001, dt) * 12);
      this.theta += (this.thetaTarget - this.theta) * ease;
      this.phi += (this.phiTarget - this.phi) * ease;
      this.radius += (this.radiusTarget - this.radius) * ease;
      this.updateCamera();

      // Quaternion in physics frame (Z up) -> three.js frame (Y up).
      this.board.quaternion.copy(C_YAW_TO_THREE).multiply(this.targetQuaternion);
      this.board.position.set(0, 0, 0);

      let headingDelta = this.headingTarget - this.headingAngle;
      while (headingDelta > Math.PI) headingDelta -= Math.PI * 2;
      while (headingDelta < -Math.PI) headingDelta += Math.PI * 2;
      this.headingAngle += headingDelta * ease;
      this.headingGroup.rotation.y = this.headingAngle;


      this.renderer.render(this.scene, this.camera);
    }
  }

  window.AttitudeScene = AttitudeScene;
})();
