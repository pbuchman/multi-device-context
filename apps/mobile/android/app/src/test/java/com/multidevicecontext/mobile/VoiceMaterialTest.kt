package com.multidevicecontext.mobile

import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import org.junit.Assert.*
import org.junit.Test
import org.w3c.dom.Element

class VoiceMaterialTest {
    private val resources = File("src/main/res")

    private fun elements(file: File, tag: String = "*"): List<Element> {
        val nodes = DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(file).getElementsByTagName(tag)
        return List(nodes.length) { nodes.item(it) as Element }
    }

    private fun checkLayout(nodes: List<Element>) {
        nodes.forEach { node ->
            val allowed = when (node.tagName) {
                "Button" -> setOf("MdcAction", "MdcAction.Filled", "MdcAction.Outlined")
                "TextView" -> setOf("MdcHeading", "MdcBody")
                "Chronometer" -> setOf("MdcDuration")
                "androidx.appcompat.widget.SwitchCompat" -> setOf("MdcPreference")
                "ScrollView", "LinearLayout", "FrameLayout", "View", "ProgressBar", "ImageView", "include" -> return@forEach
                else -> error("Unregistered voice control ${node.tagName}")
            }
            val id = node.getAttribute("android:id")
            val style = node.getAttribute("style")
            require(style.startsWith("@style/") && style.removePrefix("@style/") in allowed) { "$id uses $style" }
            for (i in 0 until node.attributes.length) {
                val name = node.attributes.item(i).nodeName.substringAfter(':')
                require(!name.startsWith("padding") && name !in setOf(
                    "textColor", "textSize", "textAppearance", "textStyle", "fontFamily", "background", "backgroundTint",
                    "minWidth", "minHeight", "letterSpacing", "thumb", "track", "elevation"
                )) { "$id overrides $name" }
            }
        }
    }

    @Test fun allVoiceLayoutsUseSharedStylesAndRejectLocalOverrides() {
        val layouts = resources.walkTopDown().filter { it.extension == "xml" && it.parentFile?.name?.startsWith("layout") == true }
        val controls = layouts.filter { it.name != "activity_main.xml" }.flatMap { elements(it) }.toList()
        checkLayout(controls)
        val primary = controls.first { it.getAttribute("android:id") == "@+id/record_action" }
        assertEquals("@style/MdcAction.Filled", primary.getAttribute("style"))
        primary.setAttribute("android:padding", "1dp")
        assertThrows(IllegalArgumentException::class.java) { checkLayout(listOf(primary)) }
    }

    @Test fun lightAndDarkContainAllSemanticRoles() {
        fun roles(variant: String) = elements(resources.resolve("$variant/voice_record_colors.xml"), "color")
            .map { it.getAttribute("name") }.toSet() - "mdc_brand"
        val day = roles("values")
        assertTrue(day.containsAll(setOf("mdc_primary", "mdc_on_primary", "mdc_outline", "mdc_error", "mdc_background")))
        assertEquals(day, roles("values-night"))
    }
}
